'use strict';

/**
 * paymentAdminController — admin-only payment operations, all school-scoped.
 */

const mongoose = require('mongoose');
const Payment = require('../models/paymentModel');
const Receipt = require('../models/receiptModel');
const School = require('../models/schoolModel');
const Student = require('../models/studentModel');
const Refund = require('../models/refundModel');
const ReconciliationReport = require('../models/reconciliationReportModel');
const { createReceipt, verifyReceiptSignature } = require('../services/receiptService');
const { finalizeConfirmedPayments } = require('../services/stellarService');
const { logAudit } = require('../services/auditService');
const { syncDurationSeconds } = require('../metrics');
const { syncPaymentsForSchool } = require('../services/stellarService');
const { initiateRefund, approveRefund, rejectRefund, completeRefund, buildPrincipal, getRefundsByPayment, getRefundsBySchool } = require('../services/refundService');
const { generateReconciliationReport } = require('../services/reconciliationService');
const lock = require('../services/distributedLock');
const { ADMIN_PAYMENT_STATUS_TRANSITIONS, PAYMENT_STATUS } = require('../constants/paymentStatus');
const { parsePagination } = require('../utils/pagination');
// #2183 — top-level imports so a missing export fails at boot, not per request.
const {
  getDeadLetterQueue,
  getRetryQueueStatus,
  getRetryBackend,
  getDeadLetterJobSchoolId,
  requeueDeadLetterJob,
} = require('../config/retryQueueSetup');
const retryService = require('../services/retryService');

// TTL for the per-school distributed sync lock (60 s — long enough to complete
// a full blockchain sync while short enough to auto-expire after a crash).
const SYNC_LOCK_TTL_MS = parseInt(process.env.SYNC_LOCK_TTL_MS || '60000', 10);

function wrapStellarError(err) {
  if (!err.code) {
    err.code = 'STELLAR_NETWORK_ERROR';
    err.message = `Stellar network error: ${err.message}`;
  }
  return err;
}

async function syncAllPayments(req, res, next) {
  const { schoolId } = req;

  // Issue #69 — replace the in-process _syncLocks Set with a cross-replica
  // distributed lock (Redis SET NX PX, in-process Map fallback when no Redis).
  // Any replica that cannot acquire the lock immediately returns 409 so the
  // caller knows a sync is already in flight somewhere in the cluster.
  const lockKey = `sync:lock:${schoolId}`;
  // acquire() returns { token, fencingToken } (or null). release() expects the
  // raw token string, so destructure — passing the whole object never matches
  // and the lock would never be released.
  const acquired = await lock.acquire(lockKey, SYNC_LOCK_TTL_MS);
  if (!acquired) {
    return res.status(409).json({ error: 'Sync already in progress', code: 'SYNC_IN_PROGRESS' });
  }
  const { token } = acquired;

  const stopSyncTimer = syncDurationSeconds.startTimer();
  try {
    const summary = await syncPaymentsForSchool(req.school);

    if (req.auditContext) {
      await logAudit({
        schoolId,
        action: 'payment_manual_sync',
        performedBy: req.auditContext.performedBy,
        targetId: schoolId,
        targetType: 'payment',
        details: { syncResult: summary },
        result: 'success',
        ipAddress: req.auditContext.ipAddress,
        userAgent: req.auditContext.userAgent,
      });
    }

    res.json({
      message: 'Sync complete',
      summary: {
        found: summary.found,
        new: summary.new,
        matched: summary.matched,
        unmatched: summary.unmatched,
        failed: summary.failed,
        alreadyProcessed: summary.alreadyProcessed,
        failedDetails: summary.failedDetails,
      },
    });
  } catch (err) {
    if (req.auditContext) {
      await logAudit({
        schoolId,
        action: 'payment_manual_sync',
        performedBy: req.auditContext.performedBy,
        targetId: schoolId,
        targetType: 'payment',
        details: {},
        result: 'failure',
        errorMessage: err.message,
        ipAddress: req.auditContext.ipAddress,
        userAgent: req.auditContext.userAgent,
      });
    }
    next(wrapStellarError(err));
  } finally {
    stopSyncTimer();
    await lock.release(lockKey, token);
  }
}

async function getSyncStatus(req, res, next) {
  try {
    const SystemConfig = require('../models/systemConfigModel');
    const lastSyncAt = await SystemConfig.get(`lastSyncAt:${req.schoolId}`);
    res.json({ lastSyncAt: lastSyncAt || null, status: lastSyncAt ? 'synced' : 'never_synced' });
  } catch (err) {
    next(err);
  }
}

async function finalizePayments(req, res, next) {
  try {
    const result = await finalizeConfirmedPayments(req.schoolId);

    if (req.auditContext) {
      await logAudit({
        schoolId: req.schoolId,
        action: 'payment_finalize',
        performedBy: req.auditContext.performedBy,
        targetId: req.schoolId,
        targetType: 'payment',
        details: { finalizeResult: result },
        result: 'success',
        ipAddress: req.auditContext.ipAddress,
        userAgent: req.auditContext.userAgent,
      });
    }

    res.json({ message: 'Finalization complete' });
  } catch (err) {
    next(err);
  }
}

async function generateReceipt(req, res, next) {
  try {
    const { schoolId } = req;
    const { txHash } = req.params;

    const existing = await Receipt.findOne({ txHash, schoolId });
    if (existing) return res.json(existing);

    const payment = await Payment.findOne({ txHash, schoolId, status: PAYMENT_STATUS.SUCCESS });
    if (!payment) {
      return res.status(404).json({ error: 'Confirmed payment not found for this transaction hash', code: 'NOT_FOUND' });
    }

    const receipt = await Receipt.create({
      txHash: payment.txHash,
      studentId: payment.studentId,
      schoolId: payment.schoolId,
      amount: payment.amount,
      assetCode: payment.assetCode || 'XLM',
      feeAmount: payment.feeAmount,
      feeValidationStatus: payment.feeValidationStatus,
      memo: payment.memo,
      confirmedAt: payment.confirmedAt,
    });

    res.status(201).json(receipt);
  } catch (err) {
    next(err);
  }
}

async function lockPaymentForUpdate(req, res, next) {
  try {
    const { schoolId } = req;
    const { paymentId } = req.params;
    const lockDurationMs = req.body.lockDurationMs || 30000;
    const lockId = `lock_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const lockDeadline = new Date(Date.now() + lockDurationMs);

    const payment = await Payment.findOneAndUpdate(
      {
        _id: paymentId,
        schoolId,
        $or: [{ lockedUntil: null }, { lockedUntil: { $exists: false } }, { lockedUntil: { $lte: new Date() } }],
      },
      { $set: { lockedUntil: lockDeadline, lockHolder: lockId } },
      { new: true },
    );

    if (!payment) {
      const exists = await Payment.findOne({ _id: paymentId, schoolId });
      if (!exists) return res.status(404).json({ error: 'Payment not found', code: 'NOT_FOUND' });
      return res.status(409).json({ error: 'Payment is currently locked by another process', code: 'PAYMENT_LOCKED', lockedUntil: exists.lockedUntil });
    }

    res.json({ locked: true, lockId, lockedUntil: lockDeadline, paymentId: payment._id });
  } catch (err) {
    next(err);
  }
}

async function unlockPayment(req, res, next) {
  try {
    const { schoolId } = req;
    const { paymentId } = req.params;
    const { lockId } = req.body;

    if (!lockId) return res.status(400).json({ error: 'lockId is required', code: 'VALIDATION_ERROR' });

    const payment = await Payment.findOneAndUpdate(
      { _id: paymentId, schoolId, lockHolder: lockId },
      { $set: { lockedUntil: null, lockHolder: null } },
      { new: true },
    );

    if (!payment) return res.status(404).json({ error: 'Payment not found or lockId does not match', code: 'NOT_FOUND' });

    res.json({ unlocked: true, paymentId: payment._id });
  } catch (err) {
    next(err);
  }
}

/** Default page size for the dead-letter listing. */
const DLQ_DEFAULT_PAGE_SIZE = 100;
/** Upper bound on how many dead-letter jobs one page may return. */
const DLQ_MAX_PAGE_SIZE = 500;

/**
 * Parses ?start=&end= into a BullMQ range. `end` is inclusive, matching
 * BullMQ's getFailed(start, end) semantics.
 * @param {object} query
 * @returns {{start: number, end: number}}
 */
function parseDlqRange(query) {
  const start = Math.max(0, parseInt(query.start, 10) || 0);
  const rawEnd = parseInt(query.end, 10);
  const end = Number.isFinite(rawEnd) && rawEnd >= start
    ? Math.min(rawEnd, start + DLQ_MAX_PAGE_SIZE - 1)
    : start + DLQ_DEFAULT_PAGE_SIZE - 1;
  return { start, end };
}

/**
 * Whether the caller may see dead-letter jobs across all schools.
 * Only super-admins (requireAdminAuth) get the unscoped view; school
 * owner/staff callers are always scoped to req.schoolId.
 * @param {object} req
 * @returns {boolean}
 */
function isDlqCrossTenantViewer(req) {
  return Boolean(req.admin) && !req.schoolId;
}

/**
 * Whether a dead-letter job belongs to the given school.
 * @param {object} job
 * @param {string} schoolId
 * @returns {boolean}
 */
function jobBelongsToSchool(job, schoolId) {
  const owner = getDeadLetterJobSchoolId(job);
  return owner !== null && owner === String(schoolId);
}

/** Shape a MongoDB PendingVerification dead letter like a BullMQ DLQ job. */
function toDlqJobFromPendingVerification(doc) {
  return {
    id: String(doc._id),
    name: 'pending-verification',
    data: {
      schoolId: doc.schoolId,
      txHash: doc.txHash,
      studentId: doc.studentId,
      attempts: doc.attempts,
      lastAttemptAt: doc.lastAttemptAt,
    },
    failedReason: doc.lastError,
  };
}

async function getDeadLetterJobs(req, res, next) {
  try {
    const { start, end } = parseDlqRange(req.query || {});
    const pageSize = end - start + 1;
    const crossTenant = isDlqCrossTenantViewer(req);
    const schoolId = req.schoolId;

    // A school caller with no resolved school sees nothing, never everything.
    if (!crossTenant && !schoolId) return res.json({ jobs: [], total: 0, start, end });

    // MongoDB retry backend (no Redis): dead letters are PendingVerification
    // documents in the dead_letter state (#2183).
    if (getRetryBackend() === 'mongodb') {
      const result = await retryService.listDeadLetters({
        limit: pageSize,
        skip: start,
        schoolId: crossTenant ? null : schoolId,
      });
      return res.json({
        jobs: result.items.map(toDlqJobFromPendingVerification),
        total: result.total,
        start,
        end,
        backend: 'mongodb',
      });
    }

    const queue = getDeadLetterQueue();
    if (!queue) return res.json({ jobs: [], total: 0, start, end, backend: 'bullmq' });

    // Dead-letter entries are added to the DLQ as plain jobs and nothing
    // consumes that queue, so they sit in the waiting state; older entries may
    // be failed or delayed. Scan all three.
    //
    // The BullMQ dead-letter queue is global, so school callers must filter by
    // the job's schoolId. Scan in batches until the requested page is filled or
    // the queue is exhausted, so a school's jobs are not hidden behind other
    // schools' failures.
    const states = ['waiting', 'delayed', 'failed'];
    const scanBatch = DLQ_MAX_PAGE_SIZE;
    const jobs = [];
    let total = 0;
    let offset = 0;

    while (jobs.length < pageSize) {
      const batch = await queue.getJobs(states, offset, offset + scanBatch - 1, false);
      if (!batch || batch.length === 0) break;
      for (const job of batch) {
        if (!job) continue;
        if (!crossTenant && !jobBelongsToSchool(job, schoolId)) continue;
        if (total >= start && jobs.length < pageSize) {
          jobs.push({
            id: job.id,
            name: job.name,
            data: job.data,
            failedReason: job.failedReason || (job.data && job.data.error) || null,
          });
        }
        total += 1;
      }
      offset += batch.length;
      if (batch.length < scanBatch) break;
    }

    res.json({ jobs, total, start, end, backend: 'bullmq' });
  } catch (err) {
    next(err);
  }
}

async function retryDeadLetterJob(req, res, next) {
  try {
    const jobId = req.params.id || req.params.jobId;
    const crossTenant = isDlqCrossTenantViewer(req);

    if (getRetryBackend() === 'mongodb') {
      // 404 (not 400/403) for malformed ids and other schools' entries, so
      // ids are not enumerable across tenants.
      if (!mongoose.isValidObjectId(jobId)) {
        return res.status(404).json({ error: 'Job not found', code: 'NOT_FOUND' });
      }
      const doc = await retryService.getPendingVerification(jobId);
      if (!doc || doc.status !== 'dead_letter') {
        return res.status(404).json({ error: 'Job not found', code: 'NOT_FOUND' });
      }
      if (!crossTenant && String(doc.schoolId) !== String(req.schoolId)) {
        return res.status(404).json({ error: 'Job not found', code: 'NOT_FOUND' });
      }
      const updated = await retryService.redriveDeadLetter(jobId);
      if (!updated) return res.status(404).json({ error: 'Job not found', code: 'NOT_FOUND' });
      return res.json({ message: 'Job queued for retry', jobId, backend: 'mongodb' });
    }

    const queue = getDeadLetterQueue();
    if (!queue) return res.status(503).json({ error: 'Retry queue unavailable', code: 'SERVICE_UNAVAILABLE' });
    const job = await queue.getJob(jobId);
    // Return 404 (not 403) for another school's job so job ids are not
    // enumerable across tenants.
    if (!job) return res.status(404).json({ error: 'Job not found', code: 'NOT_FOUND' });
    if (!crossTenant && !jobBelongsToSchool(job, req.schoolId)) {
      return res.status(404).json({ error: 'Job not found', code: 'NOT_FOUND' });
    }
    const result = await requeueDeadLetterJob(job);
    res.json({
      message: 'Job queued for retry',
      jobId,
      retryJobId: result.jobId,
      status: result.status,
      backend: 'bullmq',
    });
  } catch (err) {
    if (err && err.code === 'SERVICE_UNAVAILABLE') {
      return res.status(503).json({ error: err.message, code: 'SERVICE_UNAVAILABLE' });
    }
    if (err && err.code === 'VALIDATION_ERROR') {
      return res.status(422).json({ error: err.message, code: 'VALIDATION_ERROR' });
    }
    next(err);
  }
}

async function getQueueJobStatus(req, res, next) {
  try {
    const status = await getRetryQueueStatus();
    res.json(status || { available: false });
  } catch (err) {
    next(err);
  }
}

async function getStuckPayments(req, res, next) {
  try {
    const { findStuckPayments, STUCK_PAYMENT_THRESHOLD_MS } = require('../services/stuckPaymentReconciliation');
    const stuckPayments = await findStuckPayments();
    res.json({
      count: stuckPayments.length,
      thresholdMs: STUCK_PAYMENT_THRESHOLD_MS,
      thresholdMinutes: Math.round(STUCK_PAYMENT_THRESHOLD_MS / 60000),
      payments: stuckPayments.map((p) => ({
        txHash: p.txHash,
        studentId: p.studentId,
        amount: p.amount,
        status: p.status,
        submittedAt: p.submittedAt,
        confirmedAt: p.confirmedAt,
        schoolId: p.schoolId,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// Admin-allowed manual status transitions: from → [to, ...]
// Use the canonical transition table from constants/paymentStatus.js (Issue #72).
// ADMIN_PAYMENT_STATUS_TRANSITIONS is the wider admin-path table that allows
// transitions like DISPUTED → REFUNDED in addition to the normal set.
const ALLOWED_TRANSITIONS = ADMIN_PAYMENT_STATUS_TRANSITIONS;

/**
 * Applies one admin status transition, school-scoped, and writes the audit
 * entry. Shared by the single-payment and bulk endpoints so the two can never
 * diverge on validation, the transition table, or what gets audited.
 *
 * @param {object} params
 * @param {object} params.req - The request, for schoolId and auditContext
 * @param {string} params.txHash
 * @param {string} params.newStatus
 * @param {string} params.reason
 * @returns {Promise<object>} ok:true with the payment, or ok:false with error and code
 */
async function applyStatusTransition({ req, txHash, newStatus, reason }) {
  const payment = await Payment.findOne({ schoolId: req.schoolId, txHash });
  if (!payment) {
    return { ok: false, error: 'Payment not found', code: 'NOT_FOUND' };
  }

  const previousStatus = payment.status;
  const allowed = ALLOWED_TRANSITIONS[previousStatus] || [];
  if (!allowed.includes(newStatus)) {
    return {
      ok: false,
      error: `Cannot transition from ${previousStatus} to ${newStatus}`,
      code: 'INVALID_TRANSITION',
    };
  }

  // Set $locals.adminOverride so the pre-save hook uses ADMIN_PAYMENT_STATUS_TRANSITIONS
  // instead of the narrower PAYMENT_STATUS_TRANSITIONS.  $locals is Mongoose's
  // per-document transient store — it is never persisted and survives through save().
  payment.$locals.adminOverride = true;
  payment.status = newStatus;
  const updated = await payment.save();

  await logAudit({
    schoolId: req.schoolId,
    action: 'payment_status_update',
    performedBy: req.auditContext?.performedBy || 'unknown',
    targetId: txHash,
    targetType: 'payment',
    details: { from: previousStatus, to: newStatus, reason, adminOverride: true },
    result: 'success',
    ipAddress: req.auditContext?.ipAddress,
    userAgent: req.auditContext?.userAgent,
  });

  return { ok: true, payment: updated, previousStatus };
}

/**
 * Rejects a status/reason pair that no transition should accept.
 * @param {string} newStatus
 * @param {string} reason
 * @returns {object|null} An error body, or null when the pair is acceptable
 */
function validateStatusChange(newStatus, reason) {
  if (!newStatus || !reason) {
    return { error: 'status and reason are required', code: 'VALIDATION_ERROR' };
  }
  if (newStatus === PAYMENT_STATUS.PENDING) {
    return { error: 'Cannot transition to PENDING', code: 'INVALID_TRANSITION' };
  }
  return null;
}

async function updatePaymentStatus(req, res, next) {
  try {
    const { txHash } = req.params;
    const { status: newStatus, reason } = req.body;

    const invalid = validateStatusChange(newStatus, reason);
    if (invalid) return res.status(400).json(invalid);

    const result = await applyStatusTransition({ req, txHash, newStatus, reason });

    if (!result.ok && result.code === 'NOT_FOUND') {
      const err = new Error(result.error);
      err.code = 'NOT_FOUND';
      return next(err);
    }
    if (!result.ok) {
      return res.status(400).json({ error: result.error, code: result.code });
    }

    res.json(result.payment);
  } catch (err) {
    next(err);
  }
}

/** Most payments one bulk request may transition. */
const BULK_STATUS_UPDATE_LIMIT = parseInt(
  process.env.BULK_PAYMENT_STATUS_LIMIT || '100',
  10
);

/**
 * Rejects a malformed txHashes array.
 * @param {unknown} txHashes
 * @returns {object|null} An error body, or null when the array is acceptable
 */
function validateTxHashes(txHashes) {
  if (!Array.isArray(txHashes) || txHashes.length === 0) {
    return { error: 'txHashes must be a non-empty array', code: 'VALIDATION_ERROR' };
  }
  if (txHashes.length > BULK_STATUS_UPDATE_LIMIT) {
    return {
      error: `txHashes exceeds the limit of ${BULK_STATUS_UPDATE_LIMIT}`,
      code: 'BATCH_TOO_LARGE',
      limit: BULK_STATUS_UPDATE_LIMIT,
    };
  }
  if (txHashes.some((h) => typeof h !== 'string' || !h.trim())) {
    return { error: 'txHashes must contain only non-empty strings', code: 'VALIDATION_ERROR' };
  }
  if (new Set(txHashes).size !== txHashes.length) {
    return { error: 'txHashes contains duplicates', code: 'VALIDATION_ERROR' };
  }
  return null;
}

/**
 * PATCH /api/payments/bulk/status
 *
 * Applies one status transition to many payments during reconciliation, which
 * otherwise means one request per payment.
 *
 * Deliberately NOT all-or-nothing: a reconciliation batch routinely contains a
 * few payments that have already moved on, and failing the whole request over
 * them would leave the admin worse off than the single-payment endpoint. Each
 * txHash gets its own result, and the response reports how many succeeded.
 * Every successful transition writes the same audit entry the single endpoint
 * writes, so the trail is identical either way.
 */
async function bulkUpdatePaymentStatus(req, res, next) {
  try {
    const { txHashes, status: newStatus, reason } = req.body || {};

    const badBatch = validateTxHashes(txHashes);
    if (badBatch) return res.status(400).json(badBatch);

    const invalid = validateStatusChange(newStatus, reason);
    if (invalid) return res.status(400).json(invalid);

    // Sequential on purpose: each transition runs the model pre-save hook and
    // writes an audit entry, and a reconciliation batch is not worth holding a
    // large slice of the connection pool for.
    const results = [];
    for (const txHash of txHashes) {
      const outcome = await applyStatusTransition({ req, txHash, newStatus, reason });
      results.push(
        outcome.ok
          ? { txHash, updated: true, from: outcome.previousStatus, to: newStatus }
          : { txHash, updated: false, error: outcome.error, code: outcome.code }
      );
    }

    const updatedCount = results.filter((r) => r.updated).length;
    res.json({
      requested: txHashes.length,
      updated: updatedCount,
      failed: txHashes.length - updatedCount,
      results,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /api/payments/:txHash/suspicion-review
 *
 * Review a flagged (suspicious) payment. Resolves the false-positive / fraud
 * ambiguity an admin would otherwise have no way to act on:
 *
 *   action: 'clear'         — false positive. Removes the suspicious flag so the
 *                             payment leaves the suspicious queue.
 *   action: 'confirm_fraud' — confirmed fraudulent. Keeps it flagged/excluded
 *                             and records the determination.
 *
 * The balance-affecting status (SUCCESS/FAILED/etc.) is intentionally left to
 * the existing updatePaymentStatus flow so this endpoint never silently mutates
 * student balances. Every review is written to the audit log.
 */
async function reviewSuspiciousPayment(req, res, next) {
  try {
    const { schoolId } = req;
    const { txHash } = req.params;
    const { action, note } = req.body;

    if (!['clear', 'confirm_fraud'].includes(action)) {
      return res.status(400).json({
        error: "action must be 'clear' or 'confirm_fraud'",
        code: 'VALIDATION_ERROR',
      });
    }

    const payment = await Payment.findOne({ schoolId, txHash });
    if (!payment) {
      return res.status(404).json({ error: 'Payment not found', code: 'NOT_FOUND' });
    }
    if (!payment.isSuspicious && payment.suspicionReviewStatus === 'flagged') {
      return res.status(400).json({ error: 'Payment is not flagged as suspicious', code: 'NOT_FLAGGED' });
    }

    const previousStatus = payment.suspicionReviewStatus;
    const reviewer = req.auditContext?.performedBy || 'unknown';

    payment.suspicionReviewStatus = action === 'clear' ? 'cleared' : 'confirmed_fraud';
    payment.suspicionReviewedBy = reviewer;
    payment.suspicionReviewedAt = new Date();
    payment.suspicionReviewNote = note || null;
    // Clearing a false positive removes it from the suspicious queue; confirming
    // fraud keeps the flag.
    if (action === 'clear') payment.isSuspicious = false;

    const updated = await payment.save();

    await logAudit({
      schoolId,
      action: 'payment_suspicion_review',
      performedBy: reviewer,
      targetId: txHash,
      targetType: 'payment',
      details: {
        from: previousStatus,
        to: payment.suspicionReviewStatus,
        suspicionReason: payment.suspicionReason,
        note: note || null,
      },
      result: 'success',
      ipAddress: req.auditContext?.ipAddress,
      userAgent: req.auditContext?.userAgent,
    });

    res.json(updated);
  } catch (err) {
    next(err);
  }
}

function streamPaymentEvents(req, res) {
  const { addClient, removeClient } = require('../services/sseService');
  const { schoolId } = req;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  // addClient owns the per-connection heartbeat, enforces the per-school
  // connection cap, and — when Redis is already degraded — immediately sends
  // an sse.degraded event to this client (Issue #1054).
  if (!addClient(schoolId, res)) {
    res.write('event: error\ndata: {"error":"too_many_connections"}\n\n');
    res.end();
    return;
  }

  req.on('close', () => {
    removeClient(schoolId, res);
  });
}

async function initiatePaymentRefund(req, res, next) {
  try {
    const { schoolId } = req;
    const { txHash } = req.params;
    const { reason, amount } = req.body;

    if (!reason) return res.status(400).json({ error: 'reason is required', code: 'VALIDATION_ERROR' });

    const payment = await Payment.findOne({ schoolId, txHash, status: PAYMENT_STATUS.SUCCESS });
    if (!payment) {
      return res.status(404).json({ error: 'Confirmed payment not found', code: 'NOT_FOUND' });
    }

    // Build a stable principal object for two-person approval (#1565).
    let principal;
    try {
      principal = buildPrincipal(req.auditContext, req.admin);
    } catch (principalErr) {
      return res.status(403).json({ error: principalErr.message, code: principalErr.code });
    }

    // #1567 — default to full payment amount when no partial amount is given.
    const refundAmount = amount !== undefined && amount !== null ? Number(amount) : payment.amount;
    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      return res.status(400).json({ error: 'amount must be a positive number', code: 'VALIDATION_ERROR' });
    }

    const refund = await initiateRefund(
      schoolId,
      txHash,
      payment.studentId,
      refundAmount,
      reason,
      principal,
    );

    await logAudit({
      schoolId,
      action: 'refund_initiated',
      performedBy: principal.displayName,
      targetId: txHash,
      targetType: 'refund',
      details: {
        refundId: refund._id.toString(),
        amount: refundAmount,
        originalAmount: payment.amount,
        isPartial: refundAmount < payment.amount,
        initiatedBy: principal,
      },
      result: 'success',
      ipAddress: req.auditContext?.ipAddress,
      userAgent: req.auditContext?.userAgent,
    });

    res.status(201).json(refund);
  } catch (err) {
    if (err.code === 'AMOUNT_EXCEEDS_REFUNDABLE') {
      return res.status(400).json({ error: err.message, code: err.code, refundable: err.refundable });
    }
    if (err.code === 'REFUND_ALREADY_EXISTS') {
      return res.status(409).json({ error: err.message, code: err.code, refundId: err.refundId });
    }
    next(err);
  }
}

async function approvePaymentRefund(req, res, next) {
  try {
    const { schoolId } = req;
    const { refundId } = req.params;

    let principal;
    try {
      principal = buildPrincipal(req.auditContext, req.admin);
    } catch (principalErr) {
      return res.status(403).json({ error: principalErr.message, code: principalErr.code });
    }

    const refund = await approveRefund(refundId, principal, schoolId);

    await logAudit({
      schoolId,
      action: 'refund_approved',
      performedBy: principal.displayName,
      targetId: refund._id.toString(),
      targetType: 'refund',
      details: {
        refundId: refund._id.toString(),
        originalTxHash: refund.originalTxHash,
        initiatedBy: refund.initiatedBy,
        approvedBy: principal,
        amount: refund.amount,
      },
      result: 'success',
      ipAddress: req.auditContext?.ipAddress,
      userAgent: req.auditContext?.userAgent,
    });

    res.json(refund);
  } catch (err) {
    if (err.code === 'SELF_APPROVAL_NOT_ALLOWED' || err.code === 'INVALID_STATE') {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    if (err.code === 'UNKNOWN_PRINCIPAL') {
      return res.status(403).json({ error: err.message, code: err.code });
    }
    next(err);
  }
}

/**
 * POST /api/payments/refunds/:refundId/reject
 *
 * Reject a refund that is in approval_pending status (#1567 / #1564).
 * The rejector must be a different user from the initiator (same two-person rule).
 * The original payment is restored to SUCCESS.
 */
async function rejectPaymentRefund(req, res, next) {
  try {
    const { schoolId } = req;
    const { refundId } = req.params;
    const { reason } = req.body;

    if (!reason) return res.status(400).json({ error: 'reason is required', code: 'VALIDATION_ERROR' });

    let principal;
    try {
      principal = buildPrincipal(req.auditContext, req.admin);
    } catch (principalErr) {
      return res.status(403).json({ error: principalErr.message, code: principalErr.code });
    }

    const refund = await rejectRefund(refundId, principal, reason, schoolId);

    await logAudit({
      schoolId,
      action: 'refund_rejected',
      performedBy: principal.displayName,
      targetId: refund._id.toString(),
      targetType: 'refund',
      details: {
        refundId: refund._id.toString(),
        originalTxHash: refund.originalTxHash,
        initiatedBy: refund.initiatedBy,
        rejectedBy: principal,
        rejectionReason: reason,
        amount: refund.amount,
      },
      result: 'success',
      ipAddress: req.auditContext?.ipAddress,
      userAgent: req.auditContext?.userAgent,
    });

    res.json(refund);
  } catch (err) {
    if (err.code === 'SELF_APPROVAL_NOT_ALLOWED' || err.code === 'INVALID_STATE') {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    if (err.code === 'UNKNOWN_PRINCIPAL') {
      return res.status(403).json({ error: err.message, code: err.code });
    }
    next(err);
  }
}

/**
 * POST /api/payments/refunds/:refundId/complete
 *
 * Record a completed on-chain refund (#1564).
 * Accepts the Stellar transaction hash of the actual refund payment,
 * confirms the refund, marks the payment REFUNDED, and recalculates student
 * balances. This is the manual execution path.
 */
async function completePaymentRefund(req, res, next) {
  try {
    const { schoolId } = req;
    const { refundId } = req.params;
    const { refundTxHash } = req.body;

    if (!refundTxHash) {
      return res.status(400).json({ error: 'refundTxHash is required', code: 'VALIDATION_ERROR' });
    }

    let principal;
    try {
      principal = buildPrincipal(req.auditContext, req.admin);
    } catch (principalErr) {
      return res.status(403).json({ error: principalErr.message, code: principalErr.code });
    }

    const refund = await completeRefund(refundId, refundTxHash, principal, schoolId);

    await logAudit({
      schoolId,
      action: 'refund_completed',
      performedBy: principal.displayName,
      targetId: refund._id.toString(),
      targetType: 'refund',
      details: {
        refundId: refund._id.toString(),
        originalTxHash: refund.originalTxHash,
        refundTxHash,
        amount: refund.amount,
        completedBy: principal,
      },
      result: 'success',
      ipAddress: req.auditContext?.ipAddress,
      userAgent: req.auditContext?.userAgent,
    });

    res.json(refund);
  } catch (err) {
    if (err.code === 'INVALID_STATE') {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    if (err.code === 'UNKNOWN_PRINCIPAL') {
      return res.status(403).json({ error: err.message, code: err.code });
    }
    next(err);
  }
}

async function getPaymentRefunds(req, res, next) {
  try {
    const { schoolId } = req;
    const { txHash } = req.params;

    const refunds = await getRefundsByPayment(schoolId, txHash);
    res.json({ refunds });
  } catch (err) {
    next(err);
  }
}

async function getSchoolRefunds(req, res, next) {
  try {
    const { schoolId } = req;
    const { status } = req.query;

    const refunds = await getRefundsBySchool(schoolId, status);
    res.json({ refunds, count: refunds.length });
  } catch (err) {
    next(err);
  }
}

/**
 * Masks a student's name for the public verification response: first name plus
 * the initial of the last name (e.g. "Ada Lovelace" → "Ada L."). Never exposes
 * the full name to an unauthenticated verifier.
 * @param {string} name
 * @returns {string|null}
 */
function maskStudentName(name) {
  if (!name || typeof name !== 'string') return null;
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

/**
 * GET /api/payments/receipts/:schoolId/:receiptId/verify
 *
 * Public receipt verification. Self-contained: the schoolId travels in the URL
 * so this route does not depend on resolveSchool (it is registered before it).
 * Returns the issuing school, a masked student name, and the payment details so
 * a verifier can tell which school issued the receipt.
 */
async function verifyReceipt(req, res, next) {
  try {
    const { schoolId, receiptId } = req.params;

    if (!mongoose.isValidObjectId(receiptId)) {
      return res.status(400).json({ error: 'Invalid receipt ID', code: 'VALIDATION_ERROR' });
    }
    if (schoolId !== undefined && !schoolId.trim()) {
      return res.status(400).json({ error: 'Invalid school ID', code: 'VALIDATION_ERROR' });
    }

    const receiptQuery = schoolId
      ? { _id: receiptId, schoolId }
      : { _id: receiptId };
    const receipt = await Receipt.findOne(receiptQuery).lean();
    if (!receipt) return res.status(404).json({ error: 'Receipt not found', code: 'NOT_FOUND' });

    const schoolLookup = School.findOne({ schoolId: receipt.schoolId });
    const studentLookup = receipt.studentId
      ? Student.findOne({ schoolId: receipt.schoolId, studentId: receipt.studentId })
      : Promise.resolve(null);

    const [school, student] = await Promise.all([
      schoolLookup.select('name').lean(),
      studentLookup.select ? studentLookup.select('name').lean() : studentLookup,
    ]);

    const base = {
      receiptId,
      school: {
        name: school ? school.name : null,
        schoolId: String(receipt.schoolId),
      },
      studentMaskedName: maskStudentName(student && student.name),
      amount: receipt.amount,
      assetCode: receipt.assetCode || 'XLM',
      txHash: receipt.txHash,
      confirmedAt: receipt.confirmedAt,
    };

    let isValid = false;
    try {
      isValid = verifyReceiptSignature(receipt);
    } catch (err) {
      return res.json({ ...base, valid: false, reason: 'Signature verification failed' });
    }

    if (!isValid) {
      return res.json({ ...base, valid: false, reason: 'Receipt signature is invalid' });
    }

    res.json({ ...base, valid: true });
  } catch (err) {
    next(err);
  }
}

async function getReconciliationReports(req, res, next) {
  try {
    const { schoolId } = req;

    // parsePagination rejects non-numeric / out-of-range values with a 400
    // instead of letting NaN reach the driver (which surfaced as a 500).
    const { limit } = parsePagination(req, { defaultLimit: 50, maxLimit: 200 });

    const reports = await ReconciliationReport.find({ schoolId })
      .sort({ reportedAt: -1 })
      .limit(limit)
      .lean();

    res.json({ reports, count: reports.length });
  } catch (err) {
    next(err);
  }
}

async function generateSchoolReconciliationReport(req, res, next) {
  try {
    const { schoolId } = req;

    const report = await generateReconciliationReport(schoolId);

    await logAudit({
      schoolId,
      action: 'reconciliation_report_generated',
      performedBy: req.auditContext?.performedBy || 'unknown',
      targetId: schoolId,
      targetType: 'reconciliation',
      details: { reportId: report._id.toString(), drift: report.drift },
      result: 'success',
      ipAddress: req.auditContext?.ipAddress,
      userAgent: req.auditContext?.userAgent,
    });

    res.status(201).json(report);
  } catch (err) {
    next(err);
  }
}

/**
 * Correct a placeholder payment (zero-amount, FAILED status) once on-chain
 * verification confirms the transaction succeeded. Issue #1030.
 *
 * When a transaction is permanently misclassified as failed, the verify endpoint
 * creates a placeholder Payment (amount: 0, status: FAILED) that locks the unique
 * index. This endpoint allows an admin to correct that record with the actual
 * amount and status once the on-chain transaction is verified as successful.
 */
async function correctPlaceholderPayment(req, res, next) {
  try {
    const { schoolId } = req;
    const { txHash } = req.params;
    const { studentId, amount, status, reason } = req.body;

    if (!studentId || amount === undefined || amount === null || !status || !reason) {
      return res.status(400).json({
        error: 'studentId, amount, status, and reason are required',
        code: 'VALIDATION_ERROR',
      });
    }

    // Find the placeholder payment (zero amount, FAILED status)
    const placeholder = await Payment.findOne({ schoolId, txHash, amount: 0, status: PAYMENT_STATUS.FAILED });
    if (!placeholder) {
      return res.status(404).json({
        error: 'Placeholder payment not found (must have amount 0 and status FAILED)',
        code: 'NOT_FOUND',
      });
    }

    // Update with the actual transaction data
    const previousStatus = placeholder.status;
    const previousAmount = placeholder.amount;
    const previousStudentId = placeholder.studentId;

    placeholder.studentId = studentId;
    placeholder.amount = amount;
    placeholder.status = status;
    placeholder.feeValidationStatus = 'unknown'; // Will be recalculated as needed

    // Ensure admin override is set for the transition
    placeholder.$locals.adminOverride = true;
    const updated = await placeholder.save();

    await logAudit({
      schoolId,
      action: 'payment_placeholder_corrected',
      performedBy: req.auditContext?.performedBy || 'unknown',
      targetId: txHash,
      targetType: 'payment',
      details: {
        from: {
          studentId: previousStudentId,
          amount: previousAmount,
          status: previousStatus,
        },
        to: {
          studentId,
          amount,
          status,
        },
        reason,
      },
      result: 'success',
      ipAddress: req.auditContext?.ipAddress,
      userAgent: req.auditContext?.userAgent,
    });

    res.json(updated);
  } catch (err) {
    next(err);
  }
}

module.exports = {
  syncAllPayments,
  getSyncStatus,
  finalizePayments,
  generateReceipt,
  lockPaymentForUpdate,
  unlockPayment,
  getDeadLetterJobs,
  retryDeadLetterJob,
  getQueueJobStatus,
  getStuckPayments,
  updatePaymentStatus,
  bulkUpdatePaymentStatus,
  BULK_STATUS_UPDATE_LIMIT,
  reviewSuspiciousPayment,
  streamPaymentEvents,
  initiatePaymentRefund,
  approvePaymentRefund,
  rejectPaymentRefund,
  completePaymentRefund,
  getPaymentRefunds,
  getSchoolRefunds,
  verifyReceipt,
  getReconciliationReports,
  generateSchoolReconciliationReport,
  correctPlaceholderPayment,
  // Exposed for testing — callers can introspect the lock state
  _lock: lock,
};
