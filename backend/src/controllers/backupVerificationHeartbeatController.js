'use strict';

/**
 * backupVerificationHeartbeatController
 *
 * Handles POST /api/internal/backup-verification-heartbeat.
 * Called by scripts/test-backup-recovery.sh on a successful restore-and-verify
 * run so last_backup_verification_age_seconds stays current. See issue #1343.
 */

const { recordBackupVerificationSuccess } = require('../metrics');
const logger = require('../utils/logger');

function backupVerificationHeartbeat(req, res) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  recordBackupVerificationSuccess(nowSeconds);

  logger.info('backup-verification-heartbeat: verification success recorded', { timestamp: nowSeconds });
  return res.status(200).json({ recorded: nowSeconds });
}

module.exports = { backupVerificationHeartbeat };
