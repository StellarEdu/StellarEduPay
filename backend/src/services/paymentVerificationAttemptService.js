'use strict';

const PaymentVerificationAttempt = require('../models/paymentVerificationAttemptModel');
const logger = require('../utils/logger').child('PaymentVerificationAttemptService');

/** Persist poller verification evidence without interrupting payment processing. */
async function recordPaymentVerificationAttempt({
  schoolId,
  txHash,
  opIndex,
  outcome,
  reason,
  source,
  durationMs,
  detail,
}) {
  try {
    await PaymentVerificationAttempt.create({
      schoolId,
      txHash,
      opIndex,
      outcome,
      reason,
      source,
      durationMs,
      code: reason || outcome || 'VERIFICATION_ATTEMPT',
      message: detail || reason || outcome || '',
      attemptedAt: new Date(),
    });
  } catch (err) {
    logger.error('Failed to persist payment verification attempt', {
      schoolId,
      txHash,
      error: err.message,
    });
  }
}

module.exports = { recordPaymentVerificationAttempt };
