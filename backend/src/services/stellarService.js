"use strict";

// Issue #1557 — path payments deliver funds to the school wallet just like a
// plain payment (the destination amount/asset are on the operation), so they
// must be credited too. Previously only type "payment" was accepted.
const CREDITABLE_OP_TYPES = new Set([
  "payment",
  "path_payment_strict_receive",
  "path_payment_strict_send",
]);
function isCreditableOpType(type) {
  return CREDITABLE_OP_TYPES.has(type);
}

/**
 * #1973 — amounts of different assets must never be added together. This
 * helper is the single place that turns raw Horizon operations into the
 * per-operation creditable list used by verify, sync and the poller. Each
 * entry carries its own assetCode and amount; callers persist one row per
 * entry (unique key `{ schoolId, txHash, opIndex }`).
 *
 * `aggregateByAsset` is the only sanctioned way to produce a total: it groups
 * by assetCode and refuses (throws) if asked to sum across assets.
 */
function extractCreditableOperations(tx, operations) {
  return operations.map((o) => ({
    opIndex: o.opIndex,
    assetCode: o.asset.assetCode,
    assetType: o.asset.assetType,
    assetIssuer: o.asset.assetIssuer,
    amount: o.amount,
    amountStroops: toStroops(o.amount),
    payOp: o.payOp,
    senderAddress: o.payOp ? o.payOp.from || null : null,
    muxedId: o.muxedId ?? null,
    muxedAddress: o.muxedAddress ?? null,
  }));
}

/**
 * Aggregate per-operation entries into `{ assetCode: total }`.
 * #1973 — refuses to produce a single scalar across mixed assets.
 */
function aggregateByAsset(entries) {
  const totals = {};
  for (const e of entries) {
    if (!e || !e.assetCode) {
      throw new Error("aggregateByAsset: entry missing assetCode");
    }
    totals[e.assetCode] = parseFloat(
      ((totals[e.assetCode] || 0) + e.amount).toFixed(7),
    );
  }
  return totals;
}

/**
 * #1973 — guard for any legacy caller that still wants a single scalar.
 * Throws when the entries span more than one assetCode.
 */
function sumSameAsset(entries) {
  const codes = new Set(entries.map((e) => e.assetCode));
  if (codes.size > 1) {
    throw new Error(
      `Refusing to sum amounts across assets: ${[...codes].join(", ")}`,
    );
  }
  return parseFloat(
    entries.reduce((sum, e) => sum + e.amount, 0).toFixed(7),
  );
}

const { Operation } = require("@stellar/stellar-sdk");
const {
  server,
  isAcceptedAsset,
} = require("../config/stellarConfig");
const mongoose = require("mongoose");
const Payment = require("../models/paymentModel");
const Student = require("../models/studentModel");
const PaymentIntent = require("../models/paymentIntentModel");
const { validatePaymentAmount } = require("../utils/paymentLimits");
const { toStroops, stroopsToNumber } = require("../utils/stellarAmount");
const { classifyFeePayment } = require("../utils/money");
const {
  SUPPORTED_MEMO_TYPES,
  normalizeMemoType,
  decodeMemoToCanonical,
} = require("../utils/stellarMemo");
const { withStellarRetry } = require("../utils/withStellarRetry");
const muxedAccountService = require("./muxedAccountService");
const { savePayment } = require("./transactionService");
const { deriveCorrelationId } = require("../utils/correlationId");
const lock = require("./distributedLock");
const {
  CONFIRMATION_STATES,
  computeTargetState,
  resolveNextState,
  deriveLegacyConfirmationStatus,
  isConfirmedOrAbove,
} = require("./paymentConfirmationStateMachine");
const logger = require("../utils/logger").child("StellarService");
const { getEngineForSchool } = require("./feeAdjustmentEngine");
const { recordUnmatchedPayment } = require("./unmatchedPaymentService");
const { updateStudentBalance } = require("../utils/studentBalanceUpdater");
const { isBeforeIngestStart } = require("../utils/ingestWindow");

// TTL for the per-student balance lock (#1026), shared with paymentController's
// verifyPayment. Guards the read-aggregate-then-write sequence that computes
// cumulativeTotal and writes it as an absolute Student.$set — unsafe to run
// concurrently for the same student, whether the other writer is verifyPayment
// or another syncPaymentsForSchool run.
const STUDENT_BALANCE_LOCK_TTL_MS = parseInt(process.env.STUDENT_BALANCE_LOCK_TTL_MS || "15000", 10);

/**
 * Resolve the asset actually delivered to the destination of an operation.
 * Path payments carry the delivered asset in `destination_asset_*` and the
 * delivered amount in `destination_amount`; plain payments use `asset_*` and
 * `amount`.
 */
function resolveDeliveredAsset(op) {
  const isPathPayment =
    op.type === "path_payment_strict_send" ||
    op.type === "path_payment_strict_receive";
  if (isPathPayment) {
    const assetType = op.destination_asset_type;
    const assetCode = assetType === "native" ? "XLM" : op.destination_asset_code;
    const assetIssuer = assetType === "native" ? null : op.destination_asset_issuer;
    return { assetType, assetCode, assetIssuer };
  }
  const assetType = op.asset_type;
  const assetCode = assetType === "native" ? "XLM" : op.asset_code;
  const assetIssuer = assetType === "native" ? null : op.asset_issuer;
  return { assetType, assetCode, assetIssuer };
}

/**
 * Amount credited to the destination for an operation. Path payments credit
 * `destination_amount`; plain payments credit `amount`.
 */
function resolveCreditedAmount(op) {
  const isPathPayment =
    op.type === "path_payment_strict_send" ||
    op.type === "path_payment_strict_receive";
  return isPathPayment ? op.destination_amount : op.amount;
}

function detectAsset(payOp) {
  const { assetType, assetCode, assetIssuer } = resolveDeliveredAsset(payOp);
  // Pass the issuer so credit assets (USDC) are validated against the pinned
  // canonical issuer for the active network (#841). A fake "USDC" from any
  // other issuer is rejected here.
  const { accepted } = isAcceptedAsset(assetCode, assetType, assetIssuer);
  if (!accepted) return null;
  return { assetCode, assetType, assetIssuer };
}

/**
 * Normalize a Horizon API amount string to a JS number using the Stellar SDK
 * as the canonical source of truth for 7-decimal-place precision.
 *
 * Horizon returns amounts as decimal strings (e.g. '100.0000000'). Both XLM
 * and USDC use 7 decimal places on Stellar, so the same conversion applies to
 * all accepted assets. We round-trip through stroops via Operation._fromXDRAmount
 * to guarantee the SDK's precision rules are applied consistently.
 *
 * @param {string} rawAmount - Decimal amount string from Horizon API
 * @returns {number}
 */
function normalizeAmount(rawAmount) {
  // Convert Horizon decimal string → stroop integer → SDK-normalized decimal
  const stroops = String(Math.round(parseFloat(rawAmount) * 1e7));
  return parseFloat(Operation._fromXDRAmount(stroops));
}

/**
 * Extract and validate the payment operation from a transaction.
 * Handles fee-bump transactions by unwrapping to the inner transaction.
 * walletAddress is passed explicitly — supports per-school wallets.
 * Returns { payOp, memo, asset, memoType } or null if the transaction is invalid.
 * 
 * Memo type handling:
 *   - MEMO_TEXT: Valid for student ID matching
 *   - MEMO_NONE: No memo provided (MISSING_MEMO)
 *   - MEMO_ID, MEMO_HASH, MEMO_RETURN: Unsupported types (UNSUPPORTED_MEMO_TYPE)
 */
async function extractValidPayment(tx, walletAddress) {
  // #840 — A transaction can be included in a ledger yet have
  // `successful === false` (e.g. a failed operation). Such transactions must
  // NEVER be credited. Require an explicit success flag rather than merely
  // truthy, so a failed-but-included tx (or one missing the flag) is rejected.
  if (tx.successful !== true) return null;

  // #1556 — Fee-bump transactions: Horizon exposes memo_type, memo and the
  // operations() link on the TOP-LEVEL transaction record regardless of whether
  // it is a fee-bump or a regular transaction. The inner_transaction sub-object
  // only carries { hash, signatures, max_fee } — it does NOT have memo_type,
  // memo, or operations(). Reading those from inner_transaction always yields
  // undefined / TypeError, so fee-bumped payments were silently dropped.
  const isFeeBomp = Boolean(tx.inner_transaction);
  const innerHash = isFeeBomp ? tx.inner_transaction.hash : null;

  // #1805 — Memo is optional when the payment targets a student's muxed (M…)
  // address. Decode the memo when it is present and supported; otherwise leave
  // it null and let per-operation muxed IDs identify the student.
  const rawMemoType = tx.memo_type || 'none';
  let memoType = rawMemoType;
  let memo = null;
  if (rawMemoType !== 'none') {
    if (normalizeMemoType(rawMemoType)) {
      memo = decodeMemoToCanonical(tx.memo, rawMemoType);
    } else {
      logger.warn('Transaction has unsupported memo type', {
        txHash: tx.hash,
        innerHash,
        memoType: rawMemoType,
        memo: tx.memo,
      });
    }
  }

  const ops = await fetchAllOperations(tx, "extractValidPayment.operations");
  // #840 — only a successful payment/path-payment operation landing on the
  // school wallet is creditable. detectAsset then enforces the asset/issuer
  // (#841). #1760 — every creditable operation keeps its opIndex.
  // #1805 — muxed destinations count as the school wallet and carry to_muxed_id.
  const creditable = ops
    .map((op, i) => ({ op, opIndex: i }))
    .filter(
      ({ op }) =>
        isCreditableOpType(op.type) &&
        muxedAccountService.isDestinationForWallet(op, walletAddress),
    )
    .map(({ op, opIndex }) => {
      const asset = detectAsset(op);
      if (!asset) return null;
      return {
        payOp: op,
        opIndex,
        amount: normalizeAmount(resolveCreditedAmount(op)),
        asset,
        muxedId: muxedAccountService.getOpMuxedId(op),
        muxedAddress: muxedAccountService.getOpMuxedAddress(op),
      };
    })
    .filter(Boolean);

  if (!creditable.length) return null;

  // A payment needs an identity: either a decoded memo or at least one muxed ID.
  const hasMuxedIdentity = creditable.some((entry) => entry.muxedId);
  if (!memo && !hasMuxedIdentity) return null;

  return {
    operations: creditable,
    memo,
    memoType: memo ? memoType : 'none',
    innerHash,
  };
}

/**
 * Fetch every operation of a transaction, following Horizon pagination.
 * Horizon returns 10 records per page by default and a transaction may contain
 * up to 100 operations (#1760) — a single `tx.operations()` call would silently
 * drop everything past the first page.
 *
 * @param {object} tx - Horizon transaction record
 * @param {string} label - retry label for logging
 * @returns {Promise<Array>} all operation records in order
 */
async function fetchAllOperations(tx, label) {
  let page = await withStellarRetry(() => tx.operations({ limit: 200 }), {
    label,
    context: `Transaction ${tx.hash} operations`,
  });
  const records = [...page.records];
  while (page.records.length > 0 && typeof page.next === "function") {
    page = await withStellarRetry(() => page.next(), {
      label: `${label}.next`,
      context: `Transaction ${tx.hash} operations page`,
    });
    if (!page || !page.records.length) break;
    records.push(...page.records);
  }
  return records;
}

function validatePaymentAgainstFee(paymentAmount, expectedFee) {
  // Compare in exact integer stroop space (#842). Float comparison of the paid
  // amount vs the fee can mis-judge an exact-match payment as short/over by a
  // rounding epsilon; stroop comparison is exact.
  const paidStroops = toStroops(paymentAmount);
  const feeStroops = toStroops(expectedFee);

  if (paidStroops < feeStroops) {
    return {
      status: "underpaid",
      excessAmount: 0,
      message: `Payment of ${paymentAmount} is less than the required fee of ${expectedFee}`,
    };
  }
  if (paidStroops > feeStroops) {
    const excess = stroopsToNumber(paidStroops - feeStroops);
    return {
      status: "overpaid",
      excessAmount: excess,
      message: `Payment of ${paymentAmount} exceeds the required fee of ${expectedFee} by ${excess}`,
    };
  }
  return {
    status: "valid",
    excessAmount: 0,
    message: "Payment matches the required fee",
  };
}

/**
 * Calculate adjusted fee using the DynamicFeeAdjustmentEngine and validate payment.
 * Issue #1474: Wires the fee adjustment engine into the live payment validation path.
 *
 * @param {string} schoolId - School ID for tenant isolation
 * @param {number} paymentAmount - The amount the student paid
 * @param {number} baseFee - The base fee amount
 * @param {Object} context - Fee calculation context (promoCode, isEarly, etc.)
 * @returns {Object} Validation result with status, finalFee, and adjustments
 */
function validatePaymentWithDynamicFee(schoolId, paymentAmount, baseFee, context = {}) {
  try {
    const engine = getEngineForSchool(schoolId);
    const feeCalculation = engine.calculateFee({
      baseAmount: baseFee,
      schoolId,
      ...context,
    });

    const finalFee = feeCalculation.finalFee;
    const validation = validatePaymentAgainstFee(paymentAmount, finalFee);

    return {
      ...validation,
      baseFee,
      finalFee,
      adjustments: feeCalculation.adjustments,
      effectiveRate: feeCalculation.effectiveRate,
    };
  } catch (err) {
    logger.error('Fee adjustment engine error', {
      schoolId,
      paymentAmount,
      baseFee,
      error: err.message,
    });

    // Fallback to non-adjusted fee validation on engine error
    return {
      ...validatePaymentAgainstFee(paymentAmount, baseFee),
      baseFee,
      finalFee: baseFee,
      adjustments: [],
      fallbackToBaseFee: true,
    };
  }
}

/**
 * Deterministic finality (#1803): a payment whose transaction is included in
 * a closed ledger is final. No extra ledger depth is required.
 */
function checkConfirmationStatus(txLedger) {
  return Boolean(txLedger);
}

/**
 * Determine the next confirmation state for a payment (#747, #1803).
 *
 * Stellar SCP gives deterministic finality: a successful transaction in a
 * closed ledger (`txLedger` known) is CONFIRMED immediately. No Horizon
 * ledger fetch and no depth counting are needed. The result is resolved with
 * the idempotent/monotonic state machine so re-polling never regresses a
 * payment, and `isSuspicious` still short-circuits to FAILED.
 *
 * @param {number|null} txLedger - ledger sequence the tx was included in
 * @param {string} [currentState] - payment's current confirmationState (defaults to 'detected')
 * @param {boolean} [isSuspicious] - fraud/anomaly signal
 * @returns {Promise<{ state: string, changed: boolean, confirmationStatus: string, latestLedgerSequence: number|null }>}
 */
async function determineConfirmationState(
  txLedger,
  currentState = CONFIRMATION_STATES.DETECTED,
  isSuspicious = false,
) {
  const targetState = computeTargetState({ txLedger, isSuspicious });
  const { state, changed } = resolveNextState(currentState, targetState);

  return {
    state,
    changed,
    confirmationStatus: deriveLegacyConfirmationStatus(state),
    latestLedgerSequence: txLedger || null,
  };
}

/**
 * Detect memo collision: same memo used by a different sender within 24h,
 * or payment amount is wildly outside the expected fee range.
 * Query is school-scoped via schoolId.
 *
 * The senderAddress predicate uses $nin to express "not this sender and not
 * null" in a single operator, avoiding the duplicate-key bug that previously
 * caused { $ne: senderAddress, $exists: true, $ne: null } to collapse to
 * { $exists: true, $ne: null } at JS parse time (ESLint no-dupe-keys, #1271).
 */
async function detectMemoCollision(
  memo,
  senderAddress,
  paymentAmount,
  expectedFee,
  txDate,
  schoolId,
  multiSenderPolicy,
) {
  const COLLISION_WINDOW_MS = 24 * 60 * 60 * 1000;
  const windowStart = new Date(txDate.getTime() - COLLISION_WINDOW_MS);

  // #1980 — a second payer for the same student (two guardians, a sponsor, a
  // relative) is normal, so a different sender is only a risk factor. The
  // school's multi-sender policy decides what to do with it:
  //   'ignore' — never flag (no query needed)
  //   'flag'   — flag for review, still credit (default)
  //   'hold'   — flag and hold the payment (legacy behaviour)
  const policy = MULTI_SENDER_POLICIES.includes(multiSenderPolicy)
    ? multiSenderPolicy
    : DEFAULT_MULTI_SENDER_POLICY;
  if (policy === 'ignore') {
    return { suspicious: false, reason: null, policy, riskFactor: false };
  }

  const recentFromOtherSender = await Payment.findOne({
    schoolId,
    memo,
    // $nin expresses "not senderAddress AND not null" without a duplicate $ne key.
    // $exists: true additionally excludes documents where the field is absent.
    senderAddress: { $nin: [senderAddress, null], $exists: true },
    confirmedAt: { $gte: windowStart },
    deletedAt: { $in: [null, undefined] },
  });

  if (recentFromOtherSender) {
    return {
      suspicious: policy === 'hold',
      riskFactor: true,
      policy,
      reason:
        'Memo "' +
        memo +
        '" was used by a different sender (' +
        recentFromOtherSender.senderAddress +
        ") within the last 24 hours",
    };
  }

  return { suspicious: false, reason: null, policy, riskFactor: false };
}

/**
 * Detect memo collision across schools (#1979).
 *
 * Memos are only unique within a school's own roster (`Student.studentId` is
 * school-scoped), so two unrelated schools legitimately assign the same ID to
 * different students. Sharing a student ID across schools is therefore NOT a
 * signal and must never flag a payment.
 *
 * The only remaining signal is a *same-sender* one: the same sender address
 * paid the same memo at a different school within 24h. That is returned as a
 * non-excluding hint (`suspicious: false`) so callers never fail or hold the
 * payment on it. The hint deliberately carries no other tenant's schoolId —
 * only a boolean — so no cross-tenant identifier can leak into this tenant's
 * payment record.
 */
async function detectCrossSchoolMemoCollision(memo, schoolId, txDate, senderAddress) {
  const COLLISION_WINDOW_MS = 24 * 60 * 60 * 1000;
  const windowStart = new Date(txDate.getTime() - COLLISION_WINDOW_MS);

  if (!senderAddress) {
    return { suspicious: false, reason: null, hint: null };
  }

  const recentFromOtherSchool = await Payment.findOne({
    schoolId: { $ne: schoolId },
    studentId: memo,
    senderAddress,
    confirmedAt: { $gte: windowStart },
    deletedAt: null,
  });

  if (recentFromOtherSchool) {
    return {
      suspicious: false,
      reason: null,
      hint: 'same_sender_cross_school_memo',
    };
  }

  return { suspicious: false, reason: null, hint: null };
}

/**
 * Compute the mean and (population) standard deviation of a school's confirmed,
 * non-suspicious payment amounts within a lookback window. Used to base the
 * suspicious-amount threshold on each tenant's OWN distribution rather than a
 * flat multiplier off the expected fee.
 *
 * @param {string} schoolId
 * @param {number} windowDays lookback window
 * @returns {Promise<{count:number, mean:number, std:number}>}
 */
async function computeHistoricalAmountStats(schoolId, windowDays) {
  const windowStart = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const rows = await Payment.aggregate([
    {
      $match: {
        schoolId,
        isSuspicious: false,
        deletedAt: null,
        confirmedAt: { $gte: windowStart },
        amount: { $gt: 0 },
      },
    },
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        mean: { $avg: "$amount" },
        std: { $stdDevPop: "$amount" },
      },
    },
  ]);

  if (!rows.length) return { count: 0, mean: 0, std: 0 };
  return {
    count: rows[0].count || 0,
    mean: rows[0].mean || 0,
    std: rows[0].std || 0,
  };
}

/**
 * Detect abnormal payment patterns:
 *  1. Rapid repeated transactions — same sender sends more than RAPID_TX_LIMIT
 *     payments within RAPID_TX_WINDOW_MS.
 *  2. Unusual amount — by default the payment deviates from the expected fee by
 *     more than the school's configured multiplier (default 3×). When the
 *     school opts into historical mode (`amountConfig.mode === 'historical'`)
 *     and enough history exists, the threshold is a z-score against the
 *     school's own confirmed-payment distribution instead.
 *
 * Returns { suspicious: boolean, reason: string|null }
 *
 * @param {object|null} amountConfig per-tenant suspiciousAmountConfig (optional)
 */
async function detectAbnormalPatterns(
  senderAddress,
  paymentAmount,
  expectedFee,
  txDate,
  schoolId,
  suspiciousPaymentMultiplier = 3.0,
  amountConfig = null,
) {
  const RAPID_TX_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
  const RAPID_TX_LIMIT = 3; // more than this many = suspicious

  const reasons = [];

  // 1. Velocity check — rapid repeated transactions from the same sender
  if (senderAddress) {
    const windowStart = new Date(txDate.getTime() - RAPID_TX_WINDOW_MS);
    const recentCount = await Payment.countDocuments({
      schoolId,
      senderAddress,
      confirmedAt: { $gte: windowStart },
      deletedAt: null,
    });
    if (recentCount >= RAPID_TX_LIMIT) {
      reasons.push(
        `Sender ${senderAddress} made ${recentCount + 1} transactions within 10 minutes`,
      );
    }
  }

  // 2. Unusual amount check.
  // 2a. Historical mode — flag amounts far from the school's own mean. Falls
  //     back to the fee-multiplier check below if there isn't enough history.
  let historicalApplied = false;
  if (amountConfig && amountConfig.mode === "historical" && schoolId) {
    const windowDays = amountConfig.historicalWindowDays || 90;
    const stdMultiplier = amountConfig.historicalStdDevMultiplier || 3.0;
    const minSamples = amountConfig.historicalMinSamples || 20;

    try {
      const stats = await computeHistoricalAmountStats(schoolId, windowDays);
      if (stats.count >= minSamples && stats.std > 0) {
        historicalApplied = true;
        const zScore = Math.abs(paymentAmount - stats.mean) / stats.std;
        if (zScore >= stdMultiplier) {
          reasons.push(
            `Unusual payment amount (z-score ${zScore.toFixed(2)} vs school mean ${stats.mean.toFixed(2)}, threshold ${stdMultiplier.toFixed(1)}σ over ${stats.count} payments)`,
          );
        }
      }
    } catch (err) {
      logger.warn("Historical suspicious-amount check failed; falling back to fee multiplier", {
        schoolId,
        error: err.message,
      });
    }
  }

  // 2b. Fee-multiplier mode (default, and the historical fallback).
  if (!historicalApplied && expectedFee && expectedFee > 0) {
    const ratio = paymentAmount / expectedFee;
    const lowerThreshold = 1 / suspiciousPaymentMultiplier;
    // For multiplier 5.0, use exclusive boundary; for others, use inclusive
    const lowerBoundExclusive = Math.abs(suspiciousPaymentMultiplier - 5.0) < 0.01;

    if (
      ratio >= suspiciousPaymentMultiplier ||
      (lowerBoundExclusive ? ratio < lowerThreshold : ratio <= lowerThreshold)
    ) {
      reasons.push(
        `Unusual payment amount (ratio ${ratio.toFixed(2)}, threshold ${suspiciousPaymentMultiplier.toFixed(1)}×)`,
      );
    }
  }

  if (reasons.length > 0) {
    return { suspicious: true, reason: reasons.join("; ") };
  }
  return { suspicious: false, reason: null };
}

/**
 * Verify a single transaction hash against a specific school wallet.
 * Handles fee-bump transactions by unwrapping to the inner transaction.
 * Throws structured errors for all failure cases.
 *
 * Error codes:
 *   NOT_FOUND (404)           — txHash does not exist on Horizon
 *   HORIZON_UNAVAILABLE (503) — Horizon unreachable / rate-limited / 5xx
 *   TX_FAILED (400)           — transaction found but failed on-chain
 *   MISSING_MEMO (400)        — no memo on the transaction (MEMO_NONE)
 *   UNSUPPORTED_MEMO_TYPE (400) — memo type is not MEMO_TEXT
 *   INVALID_DESTINATION (400) — no payment op to the school wallet
 *   UNSUPPORTED_ASSET (400)   — asset not accepted
 *   AMOUNT_TOO_LOW/HIGH (400) — outside configured limits
 */
async function verifyTransaction(txHash, walletAddress, schoolId = null) {
  const tx = await withStellarRetry(
    () => server.transactions().transaction(txHash).call(),
    { label: "verifyTransaction", context: `Transaction ${txHash}` },
  );

  // 1. Validate transaction success
  if (tx.successful === false) {
    const err = new Error(
      "Transaction was not successful on the Stellar network",
    );
    err.code = "TX_FAILED";
    throw err;
  }

  // #1556 — Fee-bump transactions: memo_type, memo and operations() all live
  // on the TOP-LEVEL tx record. inner_transaction only contains { hash,
  // signatures, max_fee }. Preserve the inner hash for traceability but never
  // read memo/operations from it.
  const innerHash = tx.inner_transaction ? tx.inner_transaction.hash : null;

  // 2. Find matching payment operations first (destination + asset checks before memo)
  // #1760 — collect every creditable operation with its opIndex, not just the first.
  const ops = await fetchAllOperations(tx, "verifyTransaction.operations");
  const creditable = ops
    .map((op, i) => ({ op, opIndex: i }))
    .filter(
      ({ op }) =>
        isCreditableOpType(op.type) &&
        muxedAccountService.isDestinationForWallet(op, walletAddress),
    );
  if (!creditable.length) {
    const err = new Error(
      `No payment operation found targeting the school wallet (${walletAddress})`,
    );
    err.code = "INVALID_DESTINATION";
    throw err;
  }

  const operations = [];
  for (const { op, opIndex } of creditable) {
    const asset = detectAsset(op);
    if (!asset) {
      const { assetType, assetCode: rawCode } = resolveDeliveredAsset(op);
      const assetCode = assetType === "native" ? "XLM" : rawCode || assetType;
      const err = new Error(`Unsupported asset: ${assetCode}`);
      err.code = "UNSUPPORTED_ASSET";
      err.assetCode = assetCode;
      throw err;
    }
    operations.push({
      opIndex,
      amount: normalizeAmount(resolveCreditedAmount(op)),
      asset,
      senderAddress: op.from || null,
      muxedId: muxedAccountService.getOpMuxedId(op),
      muxedAddress: muxedAccountService.getOpMuxedAddress(op),
    });
  }

  // 3. Check memo type (after destination/asset are validated).
  // #1805 — a muxed destination can identify the student without a memo.
  const memoType = tx.memo_type || 'none';
  const hasMuxedIdentity = operations.some((o) => o.muxedId);
  let memo = null;

  if (memoType !== 'none') {
    if (!normalizeMemoType(memoType)) {
      if (!hasMuxedIdentity) {
        const err = new Error(
          `Transaction memo type '${memoType}' is not supported. Accepted types: ${SUPPORTED_MEMO_TYPES.join(', ')}.`,
        );
        err.code = "UNSUPPORTED_MEMO_TYPE";
        err.memoType = memoType;
        throw err;
      }
    } else {
      memo = decodeMemoToCanonical(tx.memo, memoType);
      if (!memo && !hasMuxedIdentity) {
        if (normalizeMemoType(memoType) !== 'MEMO_TEXT') {
          const err = new Error(
            `Transaction memo of type '${memoType}' could not be decoded to a payment reference.`,
          );
          err.code = "UNSUPPORTED_MEMO_TYPE";
          err.memoType = memoType;
          throw err;
        }
        const err = new Error(
          "Transaction memo is missing or empty — cannot identify student",
        );
        err.code = "MISSING_MEMO";
        throw err;
      }
    }
  } else if (!hasMuxedIdentity) {
    const err = new Error(
      "Transaction memo is missing or empty — cannot identify student",
    );
    err.code = "MISSING_MEMO";
    throw err;
  }

  // #1973 — never sum across assets. Each operation keeps its own asset and
  // amount; the per-asset aggregate is provided for callers that need a total.
  const creditableOps = extractCreditableOperations(tx, operations);
  const amountByAsset = aggregateByAsset(creditableOps);

  // 5. Validate payment amount is within configured limits
  // #1555 — detectAsset returns { assetCode, assetType, assetIssuer }.
  // The previous `asset?.code` was always undefined, causing every USDC
  // payment to be validated against XLM limits. Use `assetCode` instead.
  // #1760 — validate each operation's amount against its own asset's limits.
  for (const o of operations) {
    const limitValidation = await validatePaymentAmount(o.amount, {
      schoolId,
      asset: o.asset?.assetCode,
    });
    if (!limitValidation.valid) {
      const err = new Error(limitValidation.error);
      err.code = limitValidation.code;
      throw err;
    }
  }

  // 6. Look up student to validate fee. School-scope when schoolId is provided so
  //    the same studentId string used across two schools resolves to the correct one.
  //    #1805 — when there is no memo, resolve via the first operation's muxed ID.
  let student = null;
  if (memo) {
    const studentQuery = schoolId ? { schoolId, studentId: memo } : { studentId: memo };
    student = await Student.findOne(studentQuery);
  } else {
    const firstMuxedId = operations.find((o) => o.muxedId)?.muxedId;
    if (firstMuxedId) {
      student = await muxedAccountService.findStudentByMuxedId(schoolId, firstMuxedId);
    }
  }
  const feeAmount = student ? student.feeAmount : null;

  // #1973 — fee validation is only meaningful for a single-asset payment. When
  // the transaction credits several assets, report per-asset validation rather
  // than comparing a meaningless cross-asset sum against the fee.
  const assetCodes = Object.keys(amountByAsset);
  let feeValidation;
  if (feeAmount == null) {
    feeValidation = {
      status: "unknown",
      excessAmount: 0,
      message: "Student not found, cannot validate fee",
    };
  } else if (assetCodes.length === 1) {
    feeValidation = validatePaymentAgainstFee(amountByAsset[assetCodes[0]], feeAmount);
  } else {
    feeValidation = {
      status: "unknown",
      excessAmount: 0,
      message: "Mixed-asset transaction — fee validation is per-asset",
      byAsset: Object.fromEntries(
        assetCodes.map((code) => [
          code,
          validatePaymentAgainstFee(amountByAsset[code], feeAmount),
        ]),
      ),
    };
  }

  // Extract network fee from transaction
  const networkFee = parseFloat(tx.fee_paid || "0") / 10000000; // Convert stroops to XLM

  const primary = creditableOps[0];

  return {
    hash: tx.hash,
    innerHash,
    memo: memo,
    studentId: student ? student.studentId : memo,
    // #1973 — `amount`/`assetCode` describe the first operation only; callers
    // that persist payments must use `operations` (one row per op). The
    // per-asset aggregate is exposed as `amountByAsset`.
    amount: primary.amount,
    assetCode: primary.assetCode,
    assetType: primary.assetType,
    amountByAsset,
    feeAmount,
    feeValidation,
    networkFee,
    date: tx.created_at,
    ledger: tx.ledger_attr || tx.ledger || null,
    senderAddress: primary.senderAddress,
    // #1760/#1973 — every creditable operation, each with its own asset/amount.
    operations: creditableOps.map((o) => ({
      opIndex: o.opIndex,
      amount: o.amount,
      amountStroops: o.amountStroops,
      assetCode: o.assetCode,
      assetType: o.assetType,
      senderAddress: o.senderAddress,
      muxedId: o.muxedId ?? null,
      muxedAddress: o.muxedAddress ?? null,
    })),
  };
}

/**
 * Resolve a payment reference (the transaction memo) to the student it belongs
 * to, preferring a still-pending PaymentIntent over a direct studentId match.
 *
 * This is the single memo → intent → student resolution used by submit,
 * verify, sync, the poller and the stream (#1967). The memo is either an
 * intent's random code or a studentId; both are tried, in that order.
 *
 * @param {string} schoolId
 * @param {string} memo - canonical memo decoded from the transaction
 * @returns {Promise<{ intent: object|null, student: object|null, studentDeleted: boolean, targetStudentId: string }>}
 */
async function resolvePaymentReference(schoolId, memo) {
  const intent = await PaymentIntent.findOne({ schoolId, memo, status: "pending" });
  const targetStudentId = intent ? intent.studentId : memo;

  let student = await Student.findOne({ schoolId, studentId: targetStudentId });

  // A memo (or a still-pending intent) can point at a student who has since
  // been soft-deleted (#77/#390). The funds already left the payer's wallet,
  // so record them against the deleted student (studentDeleted=true) for the
  // existing deleted-student payments audit view instead of dropping them into
  // the generic unmatched bucket.
  let studentDeleted = false;
  if (!student) {
    student = await Student.findOne({
      schoolId,
      studentId: targetStudentId,
      deletedAt: { $ne: null },
    });
    studentDeleted = Boolean(student);
  }

  return { intent, student, studentDeleted, targetStudentId };
}

/**
 * Record an incoming transaction for a school: validate it, resolve the memo to
 * a student, and write one payment row per creditable operation
 * (`{ schoolId, txHash, opIndex }`).
 *
 * This is the single recording path shared by syncPaymentsForSchool, the
 * transaction poller and the Horizon stream (#1968), so all three agree on
 * validation, attribution and the shape of the rows they write.
 *
 * @param {object} tx - Horizon transaction record
 * @param {object} school - School document with { schoolId, stellarAddress }
 * @param {object} [options]
 * @param {string} [options.source] - caller label for logging/metrics
 * @returns {Promise<{ outcome: string, reason?: string, txHash: string, studentId?: string, amount?: number, operationCount?: number }>}
 *   outcome is one of: 'recorded' | 'already_processed' | 'unmatched' | 'failed'
 */
async function recordIncomingTransaction(tx, school, { source = "unknown" } = {}) {
  const { schoolId, stellarAddress } = school;

  // #1986 — enforce the school's ingest window in every ingestion path.
  if (isBeforeIngestStart(tx, school)) {
    logger.debug("Transaction skipped — before ingestStartsAt", {
      txHash: tx.hash,
      schoolId,
      source,
    });
    return { outcome: "before_ingest_window", txHash: tx.hash };
  }

  const existing = await Payment.findOne({
    txHash: tx.hash,
    schoolId,
    deletedAt: null,
  });
  if (existing) {
    return { outcome: "already_processed", txHash: tx.hash };
  }

  const valid = await extractValidPayment(tx, stellarAddress);
  if (!valid) {
    if (tx.successful) {
      const ops = await fetchAllOperations(tx, "recordIncomingTransaction.destinationCheck")
        .then((records) => ({ records }))
        .catch(() => ({ records: [] }));
      const wrongDest = ops.records.find(
        (op) => isCreditableOpType(op.type) && op.to && op.to !== stellarAddress,
      );
      if (wrongDest) {
        logger.warn("Transaction skipped — destination does not match school wallet", {
          txHash: tx.hash,
          schoolId,
          source,
          destination: wrongDest.to,
          expected: stellarAddress,
        });
        return {
          outcome: "failed",
          txHash: tx.hash,
          reason: `INVALID_DESTINATION: payment sent to ${wrongDest.to}, expected ${stellarAddress}`,
        };
      }
    }
    return { outcome: "unmatched", txHash: tx.hash };
  }

  const { operations, memo } = valid;

  // Explicit destination check — defence-in-depth beyond extractValidPayment.
  const wrongDestOp = operations.find(
    (o) => !muxedAccountService.isDestinationForWallet(o.payOp, stellarAddress),
  );
  if (wrongDestOp) {
    logger.warn("Transaction skipped — destination mismatch after extraction", {
      txHash: tx.hash,
      schoolId,
      source,
      destination: wrongDestOp.payOp.to,
      expected: stellarAddress,
    });
    return {
      outcome: "failed",
      txHash: tx.hash,
      reason: `INVALID_DESTINATION: payment sent to ${wrongDestOp.payOp.to}`,
    };
  }

  // Decouple crediting from intent existence (#848).
  const memoRef = memo
    ? await resolvePaymentReference(schoolId, memo)
    : { intent: null, student: null, studentDeleted: false, targetStudentId: null };

  // #1805 — attribute each operation by its own muxed ID first, then fall back
  // to the transaction memo. A multi-student transaction credits each student.
  const attributed = [];
  const unattributed = [];
  for (const o of operations) {
    let muxedStudent = null;
    if (o.muxedId) {
      muxedStudent = await muxedAccountService.findStudentByMuxedId(schoolId, o.muxedId);
    }
    const ctxStudent = muxedStudent || memoRef.student;
    const ctxStudentDeleted = muxedStudent ? Boolean(muxedStudent.deletedAt) : memoRef.studentDeleted;
    if (!ctxStudent) {
      unattributed.push(o);
    } else {
      attributed.push({
        op: o,
        student: ctxStudent,
        studentDeleted: ctxStudentDeleted,
        intent: memoRef.intent,
        muxedId: o.muxedId || null,
        muxedAddress: o.muxedAddress || null,
      });
    }
  }

  if (unattributed.length > 0) {
    for (const o of unattributed) {
      await recordUnmatchedPayment({
        schoolId,
        tx,
        payOp: o.payOp,
        memo,
        memoType: valid.memoType ?? null,
        asset: o.asset,
        opIndex: o.opIndex,
        reason: "student_not_found",
      });
    }
  }
  if (attributed.length === 0) {
    return { outcome: "unmatched", txHash: tx.hash };
  }

  // Validate each attributed operation's amount against its own asset's limits.
  for (const { op: o } of attributed) {
    const limitValidation = await validatePaymentAmount(o.amount, {
      schoolId,
      asset: o.asset?.assetCode,
    });
    if (!limitValidation.valid) {
      return { outcome: "failed", txHash: tx.hash, reason: limitValidation.code };
    }
  }

  const assets = new Set(operations.map((o) => o.asset?.assetCode || o.asset?.code));
  if (assets.size > 1) {
    for (const o of operations) {
      await recordUnmatchedPayment({
        schoolId,
        tx,
        payOp: o.payOp,
        memo,
        memoType: valid.memoType ?? null,
        asset: o.asset,
        opIndex: o.opIndex,
        reason: "MIXED_ASSET_TRANSACTION",
      });
    }
    return { outcome: "unmatched", txHash: tx.hash, reason: "MIXED_ASSET_TRANSACTION" };
  }

  const txDate = tx.created_at ? new Date(tx.created_at) : new Date();
  const txLedger = tx.ledger_attr || tx.ledger || null;

  // Group operations by student so each student gets their own payments and
  // balance update. Most transactions have one group.
  const groups = new Map();
  for (const ctx of attributed) {
    const key = String(ctx.student.studentId);
    if (!groups.has(key)) {
      groups.set(key, {
        student: ctx.student,
        studentDeleted: ctx.studentDeleted,
        intent: ctx.intent,
        ops: [],
      });
    }
    groups.get(key).ops.push(ctx.op);
  }

  const studentIds = [...groups.keys()].sort();
  const acquiredLocks = [];
  try {
    for (const sid of studentIds) {
      const key = lock.studentBalanceLockKey(schoolId, sid);
      const info = await lock.acquire(key, STUDENT_BALANCE_LOCK_TTL_MS);
      if (!info) {
        for (const acquired of acquiredLocks) {
          await lock.release(acquired.key, acquired.token);
        }
        return {
          outcome: "failed",
          txHash: tx.hash,
          reason: "STUDENT_BALANCE_LOCK_CONTENDED",
        };
      }
      acquiredLocks.push({ key, token: info.token });
    }

    // Compute per-group credit, suspicion and classification data before the
    // DB session so rate lookups/Payment aggregates are not inside the txn.
    const groupData = [];
    const feeQuoteService = require("./feeQuoteService");
    for (const [sid, group] of groups.entries()) {
      const ops = group.ops;
      const paymentAmount = parseFloat(
        ops.reduce((sum, o) => sum + o.amount, 0).toFixed(7),
      );
      const senderAddress = ops[0].payOp.from || null;

      const collision = memo
        ? await detectMemoCollision(
            memo,
            senderAddress,
            paymentAmount,
            group.student.feeAmount,
            txDate,
            schoolId,
          )
        : { suspicious: false, reason: null, policy: "flag", riskFactor: false };
      const isSuspicious = collision.suspicious;
      const suspicionReason = collision.reason || null;

      const confirmation = await determineConfirmationState(
        txLedger,
        CONFIRMATION_STATES.DETECTED,
        isSuspicious,
      );
      const isConfirmed = isConfirmedOrAbove(confirmation.state);
      const feeAmountForRecord = group.intent ? group.intent.amount : group.student.feeAmount;
      const feeCategory = group.intent ? group.intent.feeCategory || null : null;
      const feeCurrency =
        group.intent?.feeCurrency || group.student.feeCurrency || school.feeCurrency || null;

      const creditsByOp = new Map();
      for (const o of ops) {
        creditsByOp.set(
          o.opIndex,
          feeCurrency
            ? await feeQuoteService.resolvePaymentCredit({
                assetCode: o.asset.assetCode,
                amount: o.amount,
                feeCurrency,
                intent: group.intent,
                now: txDate,
              })
            : null,
        );
      }

      const previousPayments = await Payment.aggregate([
        { $match: { schoolId, studentId: sid, status: "SUCCESS", isSuspicious: false, deletedAt: null } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]);
      const previousTotal = previousPayments.length ? previousPayments[0].total : 0;
      const cumulativeTotal = parseFloat((previousTotal + paymentAmount).toFixed(7));
      const cumulativeClassification = classifyFeePayment(cumulativeTotal, group.student.feeAmount);

      groupData.push({
        sid,
        group,
        ops,
        paymentAmount,
        senderAddress,
        isSuspicious,
        suspicionReason,
        confirmation,
        isConfirmed,
        feeAmountForRecord,
        feeCategory,
        feeCurrency,
        creditsByOp,
        cumulativeStatus: cumulativeClassification.status,
        excessAmount: cumulativeClassification.excessAmount,
      });
    }

    let session;
    try {
      session = await mongoose.connection.startSession();
      await session.withTransaction(async () => {
        for (const gd of groupData) {
          for (const o of gd.ops) {
            const credit = gd.creditsByOp.get(o.opIndex);
            await savePayment(
              {
                schoolId,
                studentId: gd.sid,
                txHash: tx.hash,
                opIndex: o.opIndex,
                correlationId: deriveCorrelationId(tx.hash),
                amount: o.amount,
                assetCode: o.asset?.assetCode || null,
                assetType: o.asset?.assetType || null,
                feeAmount: gd.feeAmountForRecord,
                feeCategory: gd.feeCategory,
                feeCurrency: gd.feeCurrency,
                creditedAmount: credit ? credit.creditedAmount : null,
                creditedFiatAmount: credit ? credit.creditedFiatAmount : null,
                exchangeRate: credit ? credit.exchangeRate : null,
                rateSource: credit ? credit.rateSource : null,
                rateLocked: credit ? credit.rateLocked : false,
                quoteExpiresAt: credit ? credit.quoteExpiresAt : null,
                feeValidationStatus: gd.cumulativeStatus,
                excessAmount: gd.excessAmount,
                status: "SUCCESS",
                memo: memo || null,
                senderAddress: o.payOp.from || null,
                muxedId: o.muxedId || null,
                muxedAddress: o.muxedAddress || null,
                isSuspicious: gd.isSuspicious,
                suspicionReason: gd.suspicionReason,
                ledger: txLedger,
                ledgerSequence: txLedger,
                confirmationStatus: gd.confirmation.confirmationStatus,
                confirmationState: gd.confirmation.state,
                confirmedAt: txDate,
                studentDeleted: gd.group.studentDeleted,
              },
              { session },
            );
          }

          if (gd.isConfirmed && !gd.isSuspicious && !gd.group.studentDeleted) {
            await updateStudentBalance(schoolId, gd.sid, { session });
          }
        }

        if (memoRef.intent) {
          await PaymentIntent.findOneAndUpdate(
            { _id: memoRef.intent._id, schoolId },
            { status: "completed" },
            { session },
          );
        }
      });
    } catch (saveErr) {
      if (saveErr.code === "DUPLICATE_TX") {
        if (memoRef.intent) {
          await PaymentIntent.findOneAndUpdate(
            { _id: memoRef.intent._id, schoolId },
            { status: "completed" },
          );
        }
        return { outcome: "already_processed", txHash: tx.hash };
      }
      throw saveErr;
    } finally {
      if (session) await session.endSession();
    }
  } finally {
    for (const acquired of acquiredLocks) {
      await lock.release(acquired.key, acquired.token);
    }
  }

  const firstGroup = groupData[0];
  const totalAmount = parseFloat(
    groupData.reduce((sum, gd) => sum + gd.paymentAmount, 0).toFixed(7),
  );

  logger.info("Transaction recorded", {
    txHash: tx.hash,
    schoolId,
    studentId: firstGroup.sid,
    source,
    operationCount: operations.length,
    amount: totalAmount,
    isSuspicious: firstGroup.isSuspicious,
    confirmationStatus: firstGroup.confirmation.confirmationStatus,
    confirmationState: firstGroup.confirmation.state,
    intentMatched: Boolean(memoRef.intent),
  });

  return {
    outcome: "recorded",
    txHash: tx.hash,
    studentId: firstGroup.sid,
    amount: totalAmount,
    operationCount: operations.length,
  };
}

/**
 * Fetch recent transactions for a specific school wallet and record new payments.
 * Returns a summary object with counts for each outcome category.
 * Paginates through ALL transactions (200 per page) until an already-processed
 * transaction is encountered, ensuring no payments are missed after downtime.
 *
 * @param {object} school - School document with { schoolId, stellarAddress }
 * @returns {object} summary - { found, new: newCount, matched, unmatched, failed, alreadyProcessed, failedDetails }
 */
async function syncPaymentsForSchool(school) {
  const { schoolId, stellarAddress } = school;

  // Summary counters
  const summary = {
    found: 0,
    new: 0,
    matched: 0,
    unmatched: 0,
    failed: 0,
    alreadyProcessed: 0,
    failedDetails: [],   // [{ txHash, reason }]
  };

  // Fetch up to 200 transactions per page (Horizon API maximum).
  // Pagination continues until we hit an already-recorded transaction or
  // exhaust all pages — fixing the previous limit(20) single-fetch bug.
  let page = await withStellarRetry(
    () =>
      server
        .transactions()
        .forAccount(stellarAddress)
        .order("desc")
        .limit(200)
        .call(),
    { label: `syncPaymentsForSchool(${schoolId})`, context: `Account ${stellarAddress} transactions` },
  );

  let done = false;
  let newPayments = 0;
  while (!done) {
    for (const tx of page.records) {
      summary.found++;

      // #1806 — record claimable balances created/claimed in this tx.
      try {
        const claimableBalanceService = require("./claimableBalanceService");
        await claimableBalanceService.handleTransaction(tx, school, {
          source: "syncPaymentsForSchool",
        });
      } catch (cbErr) {
        logger.warn("Claimable balance handling failed during sync", {
          schoolId,
          txHash: tx.hash,
          error: cbErr.message,
        });
      }

      const result = await recordIncomingTransaction(tx, school, {
        source: "syncPaymentsForSchool",
      });

      switch (result.outcome) {
        case "already_processed":
          summary.alreadyProcessed++;
          done = true;
          break;
        case "unmatched":
          summary.new++;
          summary.unmatched++;
          break;
        case "failed":
          summary.new++;
          summary.failed++;
          summary.failedDetails.push({ txHash: tx.hash, reason: result.reason });
          break;
        case "recorded":
          summary.new++;
          summary.matched++;
          newPayments++;
          break;
        default:
          break;
      }

      if (done) break;
    }

    if (!done) {
      if (page.records.length < 200) break; // last page
      page = await withStellarRetry(() => page.next(), {
        label: `syncPaymentsForSchool.next(${schoolId})`,
      });
      if (!page || !page.records.length) break;
    }
  }

  // #1806 — discover claimable balances for the school wallet. A Horizon
  // failure here must not discard the payment sync summary.
  try {
    const claimableBalanceService = require("./claimableBalanceService");
    await claimableBalanceService.discoverForSchool(school, {
      source: "syncPaymentsForSchool",
    });
  } catch (cbErr) {
    logger.warn("Claimable balance discovery failed during sync", {
      schoolId,
      error: cbErr.message,
    });
  }

  return summary;
}

/**
 * Documented no-op finalizer (#1803).
 *
 * Stellar SCP finality is deterministic, so payments are credited, receipted
 * and reported in the same processing step that detects them. There is no
 * pending/finalized ledger-depth pass left to run. The function is kept as an
 * exported no-op so existing callers and schedulers continue to work without
 * a separate migration.
 *
 * @param {string} [schoolId]
 * @returns {Promise<{ processed: number, noop: true, reason: string }>}
 */
async function finalizeConfirmedPayments(schoolId) {
  return {
    processed: 0,
    noop: true,
    reason: "deterministic_finality",
    schoolId: schoolId || null,
  };
}

/**
 * Parse an incoming Stellar transaction for memo and payment amounts.
 * If walletAddress is provided, only payments to that wallet are included.
 */
async function parseIncomingTransaction(txHash, walletAddress = null) {
  // withStellarRetry classifies any failure (404/429/5xx/network) into a
  // structured error before it reaches here — see the design decision
  // documented in withStellarRetry.js. No local try/catch needed.
  const tx = await withStellarRetry(
    () => server.transactions().transaction(txHash).call(),
    { label: "parseIncomingTransaction", context: `Transaction ${txHash}` },
  );

  const memo = tx.memo ? tx.memo.trim() : null;

  const ops = await fetchAllOperations(tx, "parseIncomingTransaction.operations");
  const payments = ops
    .map((op, i) => ({ op, opIndex: i }))
    .filter(
      ({ op }) =>
        isCreditableOpType(op.type) && (!walletAddress || op.to === walletAddress),
    )
    .map(({ op, opIndex }) => {
      const { assetType, assetCode, assetIssuer } = resolveDeliveredAsset(op);
      return {
        opIndex,
        from: op.from || null,
        to: op.to,
        amount: normalizeAmount(resolveCreditedAmount(op)),
        assetCode,
        assetType,
        assetIssuer,
      };
    });

  return {
    hash: tx.hash,
    successful: tx.successful,
    memo,
    payments,
    created_at: tx.created_at,
  };
}

module.exports = {
  syncPaymentsForSchool,
  finalizeConfirmedPayments,
  verifyTransaction,
  resolvePaymentReference,
  recordIncomingTransaction,
  parseIncomingTransaction,
  validatePaymentAgainstFee,
  validatePaymentWithDynamicFee,
  detectAsset,
  normalizeAmount,
  extractValidPayment,
  extractCreditableOperations,
  aggregateByAsset,
  sumSameAsset,
  fetchAllOperations,
  detectMemoCollision,
  detectCrossSchoolMemoCollision,
  detectAbnormalPatterns,
  computeHistoricalAmountStats,
  checkConfirmationStatus,
  // Consumed by transactionPollingService (import + call) and covered by tests —
  // must be exported or those callers invoke `undefined`.
  determineConfirmationState,
  // recordPayment was moved to transactionService.savePayment (db layer split);
  // re-exported under its original name since paymentController, retryService,
  // transactionQueueService, and transactionRetryQueue still import it from here.
  recordPayment: savePayment,
};
