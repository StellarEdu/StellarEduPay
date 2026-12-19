'use strict';

// #2182 — keep the module reference so the startup assertion below checks
// exactly what each run will call.
const reconciliationService = require('./reconciliationService');
const SystemConfig = require('../models/systemConfigModel');
const logger = require('../utils/logger').child('ReconciliationReportScheduler');
const { register, Gauge } = require('prom-client');

// Startup assertion: a missing job function fails the boot instead of logging
// a TypeError on every tick forever.
if (typeof reconciliationService.generateAllReconciliationReports !== 'function') {
  throw new TypeError(
    'reconciliationReportScheduler: reconciliationService.generateAllReconciliationReports is not a function',
  );
}

const INTERVAL_MS = parseInt(process.env.RECONCILIATION_REPORT_INTERVAL_MS, 10) || 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = parseInt(process.env.RECONCILIATION_REPORT_CHECK_INTERVAL_MS, 10) || 5 * 60 * 1000;
const JOB_NAME = 'reconciliation_report';
// Persisted so restarts and leader changes neither skip nor duplicate a run.
const LAST_RUN_KEY = `scheduled_job:${JOB_NAME}:lastRunAt`;

let _timer = null;
let _lastRunAt = null; // epoch ms, mirrors the persisted value
let _running = false;

/**
 * job_last_success_timestamp_seconds{job} — shared with the other durable
 * jobs. Reuse the gauge if another module registered it first.
 */
function getJobLastSuccessGauge() {
  const existing = register.getSingleMetric('job_last_success_timestamp_seconds');
  if (existing) return existing;
  try {
    return new Gauge({
      name: 'job_last_success_timestamp_seconds',
      help: 'Unix timestamp of the last successful run of a scheduled job',
      labelNames: ['job'],
    });
  } catch (err) {
    return register.getSingleMetric('job_last_success_timestamp_seconds') || null;
  }
}

function recordJobSuccess(atMs) {
  try {
    const gauge = getJobLastSuccessGauge();
    if (gauge) gauge.set({ job: JOB_NAME }, Math.floor(atMs / 1000));
  } catch (err) {
    logger.warn('Failed to record reconciliation report job metric', { error: err.message });
  }
}

async function loadLastRunAt() {
  try {
    const doc = await SystemConfig.findOne({ key: LAST_RUN_KEY }).lean();
    if (doc && doc.value) {
      const ts = new Date(doc.value).getTime();
      if (Number.isFinite(ts)) return ts;
    }
  } catch (err) {
    logger.error('Failed to read reconciliation report lastRunAt', { error: err.message });
  }
  return null;
}

async function persistLastRunAt(atMs) {
  try {
    await SystemConfig.updateOne(
      { key: LAST_RUN_KEY },
      { $set: { key: LAST_RUN_KEY, value: new Date(atMs).toISOString() } },
      { upsert: true },
    );
  } catch (err) {
    logger.error('Failed to persist reconciliation report lastRunAt', { error: err.message });
  }
}

function isDue(now, lastRunAt) {
  if (lastRunAt === null) return true;
  return now - lastRunAt >= INTERVAL_MS;
}

async function runIfDue() {
  if (_running) return false;
  _running = true;
  try {
    // Read the persisted value each time so a new leader sees the old
    // leader's last run instead of its own (empty) memory.
    const lastRunAt = await loadLastRunAt();
    if (lastRunAt !== null) {
      _lastRunAt = lastRunAt;
      // Expose the persisted success time even before this replica runs the
      // job, so the overdue alert stays accurate across leader changes.
      recordJobSuccess(lastRunAt);
    }
    const now = Date.now();
    if (!isDue(now, _lastRunAt)) return false;

    const summary = await reconciliationService.generateAllReconciliationReports();

    // If every school failed, the run did not happen: leave lastRunAt alone
    // so the next tick tries again instead of waiting a whole day.
    if (summary && summary.schools > 0 && summary.generated === 0 && summary.failed.length > 0) {
      throw new Error(`Reconciliation reports failed for all ${summary.failed.length} school(s)`);
    }

    const completedAt = Date.now();
    _lastRunAt = completedAt;
    await persistLastRunAt(completedAt);
    recordJobSuccess(completedAt);
    logger.info('Reconciliation report job completed', {
      lastRunAt: new Date(completedAt).toISOString(),
      ...(summary
        ? { schools: summary.schools, generated: summary.generated, failed: summary.failed.length }
        : {}),
    });
    return true;
  } catch (err) {
    logger.error('Reconciliation report scheduler error', { error: err.message });
    return false;
  } finally {
    _running = false;
  }
}

function startReconciliationReportScheduler() {
  if (_timer) return;
  // Run immediately on start (and on leader change) if the job is overdue,
  // so restarts more frequent than the interval no longer skip the daily run.
  runIfDue();
  _timer = setInterval(runIfDue, CHECK_INTERVAL_MS);
  if (_timer.unref) _timer.unref();
  logger.info('Reconciliation report scheduler started', { intervalMs: INTERVAL_MS, checkIntervalMs: CHECK_INTERVAL_MS });
}

function stopReconciliationReportScheduler() {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
    logger.info('Reconciliation report scheduler stopped');
  }
}

function getReconciliationReportLastRunAt() {
  return _lastRunAt;
}

module.exports = {
  startReconciliationReportScheduler,
  stopReconciliationReportScheduler,
  getReconciliationReportLastRunAt,
  runIfDue,
  JOB_NAME,
  LAST_RUN_KEY,
};
