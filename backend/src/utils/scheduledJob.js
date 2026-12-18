'use strict';

const logger = require('./logger').child('ScheduledJob');
const { jobLastSuccessTimestampSeconds, jobFailuresTotal } = require('../metrics');

/**
 * Create a non-overlapping, jittered scheduled job. A failed run is logged and
 * counted; it never escapes as an unhandled rejection.
 * @param {{name: string, intervalMs: number, run: Function, jitterMs?: number, runOnStart?: boolean}} options
 */
function createScheduledJob({ name, intervalMs, run, jitterMs, runOnStart = false }) {
  if (!name || !Number.isFinite(intervalMs) || intervalMs <= 0 || typeof run !== 'function') {
    throw new TypeError('createScheduledJob requires a name, positive intervalMs, and run function');
  }

  const maxJitterMs = jitterMs == null ? Math.min(intervalMs * 0.1, 60_000) : jitterMs;
  if (!Number.isFinite(maxJitterMs) || maxJitterMs < 0 || maxJitterMs >= intervalMs) {
    throw new RangeError('jitterMs must be non-negative and less than intervalMs');
  }

  let timer = null;
  let stopped = true;
  let activeRun = null;

  function schedule() {
    if (stopped || timer) return;
    const offset = maxJitterMs ? Math.floor(Math.random() * (2 * maxJitterMs + 1)) - maxJitterMs : 0;
    const delay = Math.max(1, Math.floor(intervalMs + offset));
    timer = setTimeout(() => {
      timer = null;
      void execute();
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function execute() {
    if (activeRun) return activeRun;
    activeRun = Promise.resolve()
      .then(() => run())
      .then(() => {
        jobLastSuccessTimestampSeconds.set({ job: name }, Math.floor(Date.now() / 1000));
      })
      .catch((err) => {
        jobFailuresTotal.inc({ job: name });
        logger.error('Scheduled job failed', { job: name, error: err?.message || String(err) });
      })
      .finally(() => {
        activeRun = null;
        schedule();
      });
    return activeRun;
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    if (runOnStart) void execute();
    else schedule();
  }

  function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    return activeRun || Promise.resolve();
  }

  function runNow() {
    if (timer) clearTimeout(timer);
    timer = null;
    return execute();
  }

  return { start, stop, runNow };
}

module.exports = { createScheduledJob };
