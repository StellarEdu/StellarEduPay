'use strict';

/**
 * Shared ingestion pipeline (#2174): record a verified Stellar transaction as
 * one Payment row per creditable operation, update the student balance via
 * the canonical updater, and complete a pending payment intent.
 *
 * Used by transactionService.recordPayment (verify), horizonStreamingService
 * (stream) and retryService (re-verified transactions). This module previously
 * required non-existent models/services (models/Payment, models/Student,
 * models/Transaction, services/lockService, stellarService.updateStudentBalance)
 * and wrote fields that do not exist on the real Payment schema, so it could
 * not even be loaded. It now uses the real model paths, distributedLock and
 * utils/studentBalanceUpdater.
 */

const mongoose = require('mongoose');
const Payment = require('../models/paymentModel');
const Student = require('../models/studentModel');
const PaymentIntent = require('../models/paymentIntentModel');
const { updateStudentBalance } = require('../utils/studentBalanceUpdater');
const lock = require('./distributedLock');
const { deriveCorrelationId } = require('../utils/correlationId');
const { isBeforeIngestStart } = require('../utils/ingestWindow');
const logger = require('../utils/logger').child('PaymentIngestion');

const STUDENT_BALANCE_LOCK_TTL_MS = parseInt(process.env.STUDENT_BALANCE_LOCK_TTL_MS || '15000', 10);
const CREDITABLE_OP_TYPES = new Set(['payment', 'path_payment_strict_send', 'path_payment_strict_receive']);
const CREDITABLE_ASSETS = new Set(['XLM', 'USDC']);

/**
 * Resolve a memo/reference to a student.
 *
 * Order of resolution:
 *   1. Pending payment intent (memo === intent.memo)
 *   2. Any payment intent (memo === intent.memo) — a payment can land after
 *      the intent expired (#1977); flag it late instead of treating the
 *      8-hex memo as a student ID.
 *   3. Active student by studentId
 *   4. Soft-deleted student by studentId (deletedAt set, via utils/softDelete)
 *
 * @param {string} schoolId
 * @param {string} memo
 * @returns {Promise<{student: object|null, intent: object|null, lateIntent: boolean, studentDeleted: boolean}>}
 */
async function resolveReference(schoolId, memo) {
  if (!memo) {
    return { student: null, intent: null, lateIntent: false, studentDeleted: false };
  }

  const normalizedMemo = String(memo).trim();
  if (!normalizedMemo) {
    return { student: null, intent: null, lateIntent: false, studentDeleted: false };
  }

  // 1. Pending intent
  let intent = await PaymentIntent.findOne({
    schoolId,
    memo: normalizedMemo,
    status: 'pending',
  });

  // 2. Any intent
  if (!intent) {
    intent = await PaymentIntent.findOne({
      schoolId,
      memo: normalizedMemo,
    });
  }

  const lateIntent = Boolean(intent && intent.status === 'expired');

  async function findStudent(studentIdValue) {
    // Active first (softDelete auto-filters deletedAt: null on findOne).
    let student = await Student.findOne({ schoolId, studentId: studentIdValue });
    if (student) return { student, studentDeleted: false };
    // Explicit deletedAt condition bypasses the auto filter.
    student = await Student.findOne({
      schoolId,
      studentId: studentIdValue,
      deletedAt: { $ne: null },
    });
    return { student, studentDeleted: Boolean(student) };
  }

  if (intent && intent.studentId) {
    const found = await findStudent(intent.studentId);
    if (found.student) {
      return { student: found.student, intent, lateIntent, studentDeleted: found.studentDeleted };
    }
  }

  // 3./4. Direct studentId match (active, then soft-deleted).
  const direct = await findStudent(normalizedMemo);
  if (direct.student) {
    return {
      student: direct.student,
      intent: intent || null,
      lateIntent,
      studentDeleted: direct.studentDeleted,
    };
  }

  return { student: null, intent: intent || null, lateIntent, studentDeleted: false };
}

/**
 * Asset actually delivered to the destination of an operation. Handles both
 * raw Horizon operations (asset_*/destination_asset_*, native => XLM) and the
 * normalised operations produced by stellarService.verifyTransaction
 * ({ assetCode, assetType }).
 */
function resolveDeliveredAsset(op) {
  if (!op) return { assetType: null, assetCode: null, assetIssuer: null };
  if (op.assetCode || op.assetType) {
    return {
      assetType: op.assetType || null,
      assetCode: op.assetType === 'native' ? 'XLM' : op.assetCode || null,
      assetIssuer: op.assetIssuer || null,
    };
  }
  const isPathPayment = op.type === 'path_payment_strict_send' || op.type === 'path_payment_strict_receive';
  if (isPathPayment) {
    const assetType = op.destination_asset_type;
    return {
      assetType,
      assetCode: assetType === 'native' ? 'XLM' : op.destination_asset_code || null,
      assetIssuer: assetType === 'native' ? null : op.destination_asset_issuer || null,
    };
  }
  const assetType = op.asset_type;
  return {
    assetType,
    assetCode: assetType === 'native' ? 'XLM' : op.asset_code || null,
    assetIssuer: assetType === 'native' ? null : op.asset_issuer || null,
  };
}

/**
 * Amount credited to the destination for an operation. Path payments credit
 * `destination_amount`; plain payments credit `amount`.
 */
function resolveCreditedAmount(op) {
  if (!op) return undefined;
  const isPathPayment = op.type === 'path_payment_strict_send' || op.type === 'path_payment_strict_receive';
  if (isPathPayment) return op.destination_amount ?? op.amount;
  return op.amount ?? op.creditedAmount;
}

/** Fee currency an amount is denominated in: intent, then student, then school. */
function resolveFeeCurrency(school, student, intent) {
  return (intent && intent.feeCurrency) || (student && student.feeCurrency) || (school && school.feeCurrency) || null;
}

function unwrapOperation(entry) {
  // Accept raw Horizon ops, verifyTransaction's normalised ops, and
  // { op, opIndex } wrappers.
  if (entry && entry.op && typeof entry.op === 'object') return entry.op;
  return entry;
}

/**
 * Determine whether an operation is creditable (a payment to the school).
 */
function isCreditableOperation(op, school) {
  if (!op) return false;
  if (op.type && !CREDITABLE_OP_TYPES.has(op.type)) return false;
  if (school && school.stellarAddress && op.to && op.to !== school.stellarAddress) return false;

  const { assetCode } = resolveDeliveredAsset(op);
  if (assetCode && !CREDITABLE_ASSETS.has(assetCode)) return false;
  if (assetCode && school && school.assetCode && assetCode !== school.assetCode) return false;

  const amount = Number(resolveCreditedAmount(op));
  if (!Number.isFinite(amount) || amount <= 0) return false;
  return true;
}

/**
 * Extract the embedded operations of a transaction-like object (sync only;
 * raw Horizon records fetch their operations inside recordTransaction).
 */
function extractOperations(tx) {
  if (!tx) return [];
  if (Array.isArray(tx.operations) && tx.operations.length > 0) {
    return tx.operations.map(unwrapOperation);
  }
  if (tx.operation) {
    return [unwrapOperation(tx.operation)];
  }
  return [
    {
      type: tx.type || 'payment',
      amount: tx.amount,
      asset_code: tx.asset_code,
      asset_type: tx.asset_type,
      assetCode: tx.assetCode,
      assetType: tx.assetType,
      from: tx.from || tx.senderAddress,
      to: tx.to,
      memo: tx.memo,
    },
  ];
}

/**
 * Normalise + filter a list of operations into creditable entries, one per
 * operation. Mirrors stellarService.extractCreditableOperations' per-op
 * shape so callers never sum across assets.
 */
function extractCreditableOperations(operations, maybeOperations) {
  const ops = Array.isArray(operations) ? operations : maybeOperations;
  if (!Array.isArray(ops)) return [];
  return ops
    .map((entry, index) => {
      const op = unwrapOperation(entry);
      return {
        opIndex: (entry && entry.opIndex) ?? (op && op.opIndex) ?? index,
        amount: Number(resolveCreditedAmount(op)),
        ...resolveDeliveredAsset(op),
        senderAddress: op ? op.from || op.senderAddress || null : null,
        payOp: op,
      };
    })
    .filter((entry) => isCreditableOperation(entry.payOp, null));
}

/**
 * Extract the memo from a transaction-like object.
 */
function extractMemo(tx) {
  if (!tx) return null;
  if (tx.memo) {
    // Raw Horizon records carry an encoded memo; decode ID/HASH memos back
    // to the canonical intent/student reference (as stellarService does).
    if (tx.memo_type) {
      try {
        const { decodeMemoToCanonical } = require('../utils/stellarMemo');
        return decodeMemoToCanonical(tx.memo, tx.memo_type) || tx.memo;
      } catch (_) {
        return tx.memo;
      }
    }
    return tx.memo;
  }
  if (tx.operation && unwrapOperation(tx.operation).memo) return unwrapOperation(tx.operation).memo;
  if (Array.isArray(tx.operations)) {
    for (const entry of tx.operations) {
      const op = unwrapOperation(entry);
      if (op && op.memo) return op.memo;
    }
  }
  return null;
}

async function fetchEmbeddedOrRemoteOperations(tx) {
  if (Array.isArray(tx.operations) && tx.operations.length > 0) {
    return tx.operations.map(unwrapOperation);
  }
  // Raw Horizon transaction record: operations are behind its operations()
  // link. Lazy-require stellarService to avoid a load-time cycle
  // (stellarService -> transactionService -> paymentIngestion).
  if (typeof tx.operations === 'function') {
    const { fetchAllOperations } = require('./stellarService');
    return fetchAllOperations(tx, 'paymentIngestion.rawTx');
  }
  return extractOperations(tx);
}

/**
 * Record a transaction for a school, writing one Payment row per creditable
 * operation. Runs inside a single Mongo transaction, guarded by the shared
 * per-student distributed lock (distributedLock.studentBalanceLockKey).
 *
 * @param {object} tx - transaction-like object (hash, memo, operations, ...)
 * @param {object} school - school document ({ schoolId, stellarAddress, ... })
 * @param {object} [options]
 * @param {string} [options.source] - 'sync' | 'poller' | 'stream' | 'verify' | 'retry'
 * @returns {Promise<{payments: object[], student: object|null, skipped: boolean, processed: boolean, paymentsRecorded: number, reason?: string}>}
 */
async function recordTransaction(tx, school, { source = 'unknown' } = {}) {
  if (!tx || !school) {
    throw new Error('recordTransaction requires a transaction and a school');
  }

  const schoolId = String(school.schoolId || school._id || school.id || '');
  const txHash = tx.hash || tx.txHash || tx.transactionHash;
  if (!schoolId) throw new Error('recordTransaction requires a schoolId');
  if (!txHash) throw new Error('recordTransaction requires a transaction hash');

  const skippedResult = (student, reason) => ({
    payments: [],
    student: student || null,
    skipped: true,
    processed: false,
    paymentsRecorded: 0,
    reason,
  });

  if (tx.successful === false) {
    logger.info('paymentIngestion: failed transaction skipped', { source, schoolId, txHash });
    return skippedResult(null, 'tx_failed');
  }

  if (isBeforeIngestStart(tx, school)) {
    logger.debug('paymentIngestion: transaction before ingestStartsAt skipped', { source, schoolId, txHash });
    return skippedResult(null, 'before_ingest_window');
  }

  const memo = extractMemo(tx);
  const { student, intent, studentDeleted } = await resolveReference(schoolId, memo);

  if (!student) {
    logger.warn('paymentIngestion: student not found', {
      source,
      schoolId,
      txHash,
      memo,
    });
    return skippedResult(null, 'student_not_found');
  }

  const operations = await fetchEmbeddedOrRemoteOperations(tx);
  const creditableOps = operations
    .map((op, index) => ({ op, index }))
    .filter(({ op }) => isCreditableOperation(op, school));

  if (creditableOps.length === 0) {
    logger.info('paymentIngestion: no creditable operations', {
      source,
      schoolId,
      txHash,
    });
    return skippedResult(student, 'no_creditable_operations');
  }

  const feeCurrency = resolveFeeCurrency(school, student, intent);
  const feeAmount = intent && typeof intent.amount === 'number' ? intent.amount : student.feeAmount ?? null;
  const feeCategory = intent?.feeCategory || null;
  const txDate = tx.created_at ? new Date(tx.created_at) : tx.date ? new Date(tx.date) : new Date();
  const txLedger = tx.ledger_attr ?? tx.ledger ?? null;

  const studentLockKey = lock.studentBalanceLockKey(schoolId, student.studentId);
  const lockInfo = await lock.acquire(studentLockKey, STUDENT_BALANCE_LOCK_TTL_MS);
  if (!lockInfo) {
    logger.info('paymentIngestion: student balance lock contended', { source, schoolId, txHash });
    return skippedResult(student, 'lock_contended');
  }

  const session = await mongoose.startSession();
  const createdPayments = [];
  let updatedStudent = student;

  try {
    await session.withTransaction(async () => {
      // Lazy-require: transactionService requires this module at load time.
      const { savePayment } = require('./transactionService');

      for (const { op, index } of creditableOps) {
        const opIndex = op.opIndex ?? index;
        const amount = Number(resolveCreditedAmount(op));
        const { assetCode, assetType } = resolveDeliveredAsset(op);

        // Collision detection: same tx hash + operation index already recorded.
        // The unique { schoolId, txHash, opIndex } index remains authoritative.
        const existing = await Payment.findOne({
          schoolId,
          txHash,
          opIndex,
        }).session(session);

        if (existing) {
          logger.info('paymentIngestion: duplicate payment skipped', {
            source,
            schoolId,
            txHash,
            operationIndex: opIndex,
          });
          continue;
        }

        const payment = await savePayment(
          {
            schoolId,
            studentId: student.studentId,
            txHash,
            opIndex,
            correlationId: deriveCorrelationId(txHash),
            amount,
            assetCode,
            assetType,
            feeAmount,
            feeCategory,
            feeCurrency,
            // Balances sum creditedAmount only (#1974); leave null rather than
            // invent a conversion when the asset differs from the fee currency.
            creditedAmount: assetCode && feeCurrency && assetCode === feeCurrency ? amount : null,
            status: 'SUCCESS',
            memo: memo || null,
            senderAddress: op.from || op.senderAddress || tx.senderAddress || null,
            ledger: txLedger,
            ledgerSequence: txLedger,
            confirmedAt: txDate,
            studentDeleted: !!studentDeleted,
          },
          { session },
        );
        createdPayments.push(payment);
      }

      if (createdPayments.length > 0) {
        if (!studentDeleted) {
          updatedStudent =
            (await updateStudentBalance(schoolId, student.studentId, { session })) || student;
        }

        if (intent && intent.status === 'pending') {
          await PaymentIntent.findOneAndUpdate(
            { _id: intent._id, schoolId },
            { status: 'completed' },
            { session },
          );
        }
      }
    });
  } catch (err) {
    logger.error('paymentIngestion: failed to record transaction', {
      source,
      schoolId,
      txHash,
      error: err.message,
    });
    if (err.code === 'DUPLICATE_TX' || err.code === 11000) {
      return skippedResult(student, 'duplicate');
    }
    throw err;
  } finally {
    await session.endSession();
    await lock.release(studentLockKey, lockInfo.token);
  }

  return {
    payments: createdPayments,
    student: updatedStudent,
    skipped: createdPayments.length === 0,
    processed: createdPayments.length > 0,
    paymentsRecorded: createdPayments.length,
    reason: createdPayments.length === 0 ? 'duplicate' : undefined,
  };
}

module.exports = {
  resolveReference,
  recordTransaction,
  isCreditableOperation,
  extractOperations,
  extractCreditableOperations,
  extractMemo,
  resolveCreditedAmount,
  resolveDeliveredAsset,
  resolveFeeCurrency,
};
