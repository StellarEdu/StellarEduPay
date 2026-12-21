'use strict';

/**
 * backupRestoreTestHeartbeatController
 *
 * Handles POST /api/internal/backup-restore-test-heartbeat.
 * Called by the weekly backup-restore-test CI job
 * (.github/workflows/backup-restore-test.yml) after
 * scripts/test-backup-recovery.sh succeeds, so
 * last_backup_restore_test_age_seconds stays current. See issue #1413.
 */

const { recordBackupRestoreTestSuccess } = require('../metrics');
const logger = require('../utils/logger');

function backupRestoreTestHeartbeat(req, res) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  recordBackupRestoreTestSuccess(nowSeconds);

  logger.info('backup-restore-test-heartbeat: restore test success recorded', { timestamp: nowSeconds });
  return res.status(200).json({ recorded: nowSeconds });
}

module.exports = { backupRestoreTestHeartbeat };
