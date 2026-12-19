'use strict';

// #885 — Archive-instead-of-delete: records are never hard-deleted.
// The scheduler marks old entries as archived=true so they can be offloaded
// to cold storage without losing forensic/compliance value.
//
// #1609 — Retention is controlled by a single setting. AUDIT_LOG_RETENTION_DAYS
// is the canonical variable; AUDIT_LOG_TTL_DAYS is accepted as a deprecated
// alias so operators migrating from the old TTL index keep working. The TTL
// index on `auditlogs` is dropped in migration 002 so entries are archived,
// never hard-deleted, before any offload to cold storage.

// #2181 — keep the module reference (not a destructured binding) so the
// startup assertion below sees exactly what each tick will call.
const auditService = require('./auditService');
const logger = require('../utils/logger');

// Startup assertion: a missing job function fails the boot, loudly, instead of
// crashing the leader on the first timer tick.
if (typeof auditService.archiveAuditLogs !== 'function') {
  throw new TypeError('auditLogCleanupService: auditService.archiveAuditLogs is not a function');
}

const INTERVAL_MS = 10 * 60 * 1000;

function resolveRetentionDays() {
  const raw = process.env.AUDIT_LOG_RETENTION_DAYS || process.env.AUDIT_LOG_TTL_DAYS;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 730;
}

const RETENTION_DAYS = resolveRetentionDays();
let _timer = null;

let _running = false;

/**
 * One archive tick. Never throws and never rejects: a failure is logged and the
 * next tick tries again. An exception escaping a timer callback is an
 * uncaughtException, which errorHandling.js answers with process.exit(1), so
 * the leader used to die every interval (#2181).
 */
async function runAuditLogCleanup() {
  if (_running) return null;
  _running = true;
  try {
    return await auditService.archiveAuditLogs(RETENTION_DAYS);
  } catch (err) {
    logger.error('[AuditLogCleanup] Audit log archive run failed', { error: err.message });
    return null;
  } finally {
    _running = false;
  }
}

function startAuditLogCleanupScheduler() {
  if (_timer) return;
  _timer = setInterval(() => { runAuditLogCleanup(); }, INTERVAL_MS);
  if (_timer.unref) _timer.unref();
}

function stopAuditLogCleanupScheduler() {
  if (_timer) { clearInterval(_timer); _timer = null; }
}

module.exports = {
  startAuditLogCleanupScheduler,
  stopAuditLogCleanupScheduler,
  runAuditLogCleanup,
  resolveRetentionDays,
};
