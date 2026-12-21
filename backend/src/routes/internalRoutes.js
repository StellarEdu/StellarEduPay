'use strict';

/**
 * POST /api/internal/backup-heartbeat
 *
 * Called by scripts/backup.sh immediately after a successful backup so that
 * the backup_last_success_timestamp_seconds Prometheus metric stays current.
 * See issue #1102 and backupHeartbeatController for implementation details.
 *
 * The router is mounted at /api/internal in app.js (issue #1593). The
 * last-success timestamp is persisted via SystemConfig (key
 * `backupLastSuccessAt`) so every replica exposes the same value and it
 * survives restarts.
 */

const express = require('express');
const router = express.Router();
const { rl } = require('../middleware/rateLimiter');
const { requireInternalToken } = require('../middleware/internalToken');

const internalHeartbeatLimiter = rl(60 * 1000, 10, { error: 'Too many internal heartbeat attempts, please try again later.', code: 'RATE_LIMIT_EXCEEDED' }, { name: 'internal:backup-heartbeat' });
router.use(internalHeartbeatLimiter, requireInternalToken('BACKUP_NOTIFY_TOKEN'));
const { backupHeartbeat } = require('../controllers/backupHeartbeatController');
const { backupVerificationHeartbeat } = require('../controllers/backupVerificationHeartbeatController');
const { backupRestoreTestHeartbeat } = require('../controllers/backupRestoreTestHeartbeatController');

router.post('/backup-heartbeat', backupHeartbeat);
router.post('/backup-verification-heartbeat', backupVerificationHeartbeat);
router.post('/backup-restore-test-heartbeat', backupRestoreTestHeartbeat);

module.exports = router;
