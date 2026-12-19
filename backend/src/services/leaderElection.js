'use strict';

const lock = require('./distributedLock');
const logger = require('../utils/logger');
const SystemConfig = require('../models/systemConfigModel');
const { register, Gauge } = require('prom-client');

// Interval at which we check whether a durable job is due. Short enough that a
// daily job still fires promptly after a restart or leader change.
const JOB_CHECK_INTERVAL_MS = 5 * 60 * 1000;

// Gauge exposing the last successful run timestamp (seconds since epoch) per job.
let jobLastSuccessGauge = null;
function getJobLastSuccessGauge() {
  if (jobLastSuccessGauge) return jobLastSuccessGauge;
  try {
    jobLastSuccessGauge = new Gauge({
      name: 'job_last_success_timestamp_seconds',
      help: 'Unix timestamp of the last successful run of a scheduled job',
      labelNames: ['job'],
    });
    register.registerMetric(jobLastSuccessGauge);
  } catch (err) {
    // Metric may already be registered (e.g. hot reload); reuse the existing one.
    jobLastSuccessGauge = register.getSingleMetric('job_last_success_timestamp_seconds') || null;
  }
  return jobLastSuccessGauge;
}

// Durable, restart-safe scheduled jobs. Each entry runs at most once per
// `intervalMs`, tracked via a persisted `lastRunAt` so restarts and leader
// changes cannot reset the timer and skip a daily run.
const durableJobs = [];
let durableJobsTimer = null;
let durableJobsRunning = false;

function registerDurableJob(name, intervalMs, run) {
  if (!name || typeof run !== 'function') return;
  if (durableJobs.some((job) => job.name === name)) return;
  durableJobs.push({ name, intervalMs, run });
}

async function getLastRunAt(name) {
  const config = await SystemConfig.findOne({ key: `scheduled_job:${name}:lastRunAt` }).lean();
  if (!config || !config.value) return null;
  const ts = new Date(config.value);
  return Number.isNaN(ts.getTime()) ? null : ts;
}

async function setLastRunAt(name, when) {
  await SystemConfig.updateOne(
    { key: `scheduled_job:${name}:lastRunAt` },
    { $set: { key: `scheduled_job:${name}:lastRunAt`, value: when.toISOString() } },
    { upsert: true }
  );
}

async function runDurableJobs() {
  if (durableJobsRunning) return;
  durableJobsRunning = true;
  try {
    const now = Date.now();
    for (const job of durableJobs) {
      try {
        const lastRunAt = await getLastRunAt(job.name);
        const due = !lastRunAt || now - lastRunAt.getTime() >= job.intervalMs;
        if (!due) continue;

        await job.run();

        const completedAt = new Date();
        await setLastRunAt(job.name, completedAt);

        const gauge = getJobLastSuccessGauge();
        if (gauge) gauge.set({ job: job.name }, Math.floor(completedAt.getTime() / 1000));

        logger.info(`Durable job "${job.name}" completed`);
      } catch (err) {
        logger.error(`Durable job "${job.name}" failed: ${err.message}`);
      }
    }
  } finally {
    durableJobsRunning = false;
  }
}

function startDurableJobs() {
  if (durableJobsTimer) return;
  // Run immediately on start so a restart/leader change does not delay a due job.
  runDurableJobs().catch((err) => logger.error(`Durable jobs initial run failed: ${err.message}`));
  durableJobsTimer = setInterval(() => {
    runDurableJobs().catch((err) => logger.error(`Durable jobs check failed: ${err.message}`));
  }, JOB_CHECK_INTERVAL_MS);
  if (durableJobsTimer.unref) durableJobsTimer.unref();
}

function stopDurableJobs() {
  if (durableJobsTimer) {
    clearInterval(durableJobsTimer);
    durableJobsTimer = null;
  }
}

const LEADER_LOCK_KEY = 'scheduler:leader';
const LEADER_LOCK_TTL_MS = parseInt(process.env.LEADER_LOCK_TTL_MS, 10) || 30_000;
const LEADER_RENEW_INTERVAL_MS = parseInt(process.env.LEADER_RENEW_INTERVAL_MS, 10) || 15_000;
const LEADER_ACQUIRE_INTERVAL_MS = parseInt(process.env.LEADER_ACQUIRE_INTERVAL_MS, 10) || 10_000;

/**
 * Leader election service.
 *
 * Uses the distributed lock (Redis, with fencing tokens) to ensure only one
 * instance runs leader-only schedulers at a time. When leadership is acquired
 * the registered `onElected` callbacks and schedulers are started, together
 * with the durable jobs; when it is lost (or on stop) they are stopped.
 *
 * The module exports a ready-to-use singleton (`require('./leaderElection')`)
 * whose API is `register(onElected, onDemoted)`, `registerScheduler({ start,
 * stop })`, `start()`, `stop()`, `isLeader()`, `getFencingToken()` and
 * `getTenureSeconds()`. The class itself is exported as `LeaderElection` so
 * tests can build an instance around a fake lock store.
 */
class LeaderElection {
  constructor(options = {}) {
    this.lock = options.lock || lock;
    this.lockKey = options.lockKey || LEADER_LOCK_KEY;
    this.lockTtlMs = options.lockTtlMs || LEADER_LOCK_TTL_MS;
    this.renewIntervalMs = options.renewIntervalMs || LEADER_RENEW_INTERVAL_MS;
    this.acquireIntervalMs = options.acquireIntervalMs || LEADER_ACQUIRE_INTERVAL_MS;
    // Durable jobs are process-wide; only the singleton drives them by default.
    this.manageDurableJobs = options.manageDurableJobs !== undefined ? options.manageDurableJobs : true;

    this._isLeader = false;
    // Wall-clock ms at which the current leadership term began; null when not
    // the leader. Drives leader_election_tenure_seconds (#1378).
    this._leaderSince = null;
    this._token = null;
    this._fencingToken = null;
    this._renewTimer = null;
    this._acquireTimer = null;
    this._running = false;
    this._resetCallbacks();

    // Bind the public API so methods can be passed around / destructured.
    for (const name of [
      'register', 'registerScheduler', 'start', 'stop',
      'isLeader', 'getFencingToken', 'getTenureSeconds',
    ]) {
      this[name] = this[name].bind(this);
    }
  }

  _resetCallbacks() {
    this._callbacks = { onElected: [], onDemoted: [] };
  }

  /** Register callbacks run when this instance gains / loses leadership. */
  register(onElected, onDemoted) {
    if (typeof onElected === 'function') this._callbacks.onElected.push(onElected);
    if (typeof onDemoted === 'function') this._callbacks.onDemoted.push(onDemoted);
  }

  /** Register a scheduler object exposing `start()` and/or `stop()`. */
  registerScheduler(scheduler) {
    if (!scheduler) return;
    this.register(
      typeof scheduler.start === 'function' ? () => scheduler.start() : null,
      typeof scheduler.stop === 'function' ? () => scheduler.stop() : null
    );
  }

  _runCallbacks(kind) {
    for (const cb of this._callbacks[kind]) {
      try {
        cb();
      } catch (err) {
        logger.error(`Leader ${kind} callback failed: ${err.message}`);
      }
    }
  }

  async _tryAcquire() {
    if (this._isLeader) return true;
    const acquired = await this.lock.acquire(this.lockKey, this.lockTtlMs);
    if (acquired && !this._isLeader) {
      this._isLeader = true;
      this._leaderSince = Date.now();
      this._token = acquired.token;
      this._fencingToken = acquired.fencingToken;
      logger.info(`Elected leader (fencingToken=${acquired.fencingToken}) — starting leader schedulers`);
      this._startRenew();
      this._runCallbacks('onElected');
      if (this.manageDurableJobs) startDurableJobs();
    }
    return !!acquired;
  }

  async _renew() {
    if (!this._isLeader || !this._token) return;
    const renewed = await this.lock.renew(this.lockKey, this._token, this.lockTtlMs);
    if (!renewed) {
      logger.warn('Lost leadership — lock taken by another instance');
      this._demote();
    }
  }

  _demote() {
    this._isLeader = false;
    this._leaderSince = null;
    this._token = null;
    this._fencingToken = null;
    this._stopRenew();
    logger.info('Demoted from leader — stopping leader schedulers');
    this._runCallbacks('onDemoted');
    if (this.manageDurableJobs) stopDurableJobs();
  }

  _startRenew() {
    this._stopRenew();
    this._renewTimer = setInterval(() => {
      this._renew().catch((err) => logger.error(`Leader lock renew failed: ${err.message}`));
    }, this.renewIntervalMs);
    if (this._renewTimer.unref) this._renewTimer.unref();
  }

  _stopRenew() {
    if (this._renewTimer) {
      clearInterval(this._renewTimer);
      this._renewTimer = null;
    }
  }

  _startAcquire() {
    this._stopAcquire();
    this._acquireTimer = setInterval(() => {
      this._tryAcquire().catch((err) => logger.error(`Leader election error: ${err.message}`));
    }, this.acquireIntervalMs);
    if (this._acquireTimer.unref) this._acquireTimer.unref();
  }

  _stopAcquire() {
    if (this._acquireTimer) {
      clearInterval(this._acquireTimer);
      this._acquireTimer = null;
    }
  }

  async start() {
    if (this._running) return;
    this._running = true;

    const redisEnabled = Boolean(process.env.REDIS_HOST);
    const replicaCount = parseInt(process.env.REPLICA_COUNT || '1', 10);

    if (!redisEnabled && replicaCount > 1) {
      logger.error(
        '[CRITICAL] Leader election: REDIS_HOST is not configured, but REPLICA_COUNT > 1. ' +
        'Refusing to start leader election without distributed locks: every replica would ' +
        'believe it is the leader and run all leader-only schedulers N times per cycle.'
      );
      this._running = false;
      throw new Error('Leader election requires Redis when REPLICA_COUNT > 1');
    }

    logger.info(
      `Starting leader election (redis=${redisEnabled}, replicas=${replicaCount}, ` +
      `ttl=${this.lockTtlMs}ms, renew=${this.renewIntervalMs}ms, acquire=${this.acquireIntervalMs}ms)`
    );

    let acquired = false;
    try {
      acquired = await this._tryAcquire();
    } catch (err) {
      logger.error(`Initial leader election attempt failed: ${err.message}`);
    }
    if (!acquired) logger.info('Did not win initial election — will retry periodically');
    this._startAcquire();
  }

  async stop() {
    this._running = false;
    this._stopAcquire();
    if (this._isLeader) {
      const token = this._token;
      this._demote();
      if (token) {
        try {
          await this.lock.release(this.lockKey, token);
        } catch (err) {
          logger.error(`Leader lock release failed: ${err.message}`);
        }
      }
    }
    this._resetCallbacks();
    logger.info('Leader election stopped');
  }

  isLeader() {
    return this._isLeader;
  }

  getFencingToken() {
    return this._fencingToken;
  }

  /** Seconds this instance has continuously held leadership; 0 when not leader. */
  getTenureSeconds() {
    if (!this._isLeader || this._leaderSince === null) return 0;
    return Math.max(0, (Date.now() - this._leaderSince) / 1000);
  }
}

// Ready-made singleton used by app.js, shutdownManager and the metrics gauges.
const instance = new LeaderElection();

module.exports = instance;
module.exports.LeaderElection = LeaderElection;
module.exports.registerDurableJob = registerDurableJob;
module.exports.startDurableJobs = startDurableJobs;
module.exports.stopDurableJobs = stopDurableJobs;
module.exports.runDurableJobs = runDurableJobs;
module.exports.JOB_CHECK_INTERVAL_MS = JOB_CHECK_INTERVAL_MS;
module.exports.LEADER_LOCK_KEY = LEADER_LOCK_KEY;
