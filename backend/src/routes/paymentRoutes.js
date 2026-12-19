'use strict';

const express = require('express');
const { requireAdminAuth, requireSchoolAuth } = require('../middleware/auth');

const {
  getPaymentInstructions,
  createPaymentIntent,
  verifyPayment,
  submitTransaction,
  verifyTransactionHash,
} = require('../controllers/paymentController');

const {
  getAcceptedAssets,
  getPaymentLimitsEndpoint,
  getStudentPayments,
  getAllPayments,
  getOverpayments,
  getStudentBalance,
  getSuspiciousPayments,
  getPendingPayments,
  getRetryQueue,
  getExchangeRates,
  getPaymentSummary,
} = require('../controllers/paymentQueryController');

const {
  syncAllPayments,
  getSyncStatus,
  finalizePayments,
  generateReceipt,
  getDeadLetterJobs,
  retryDeadLetterJob,
  getQueueJobStatus,
  getStuckPayments,
  updatePaymentStatus,
  bulkUpdatePaymentStatus,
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
  lockPaymentForUpdate,
  unlockPayment,
} = require('../controllers/paymentAdminController');

const {
  validateStudentIdParam,
  validatePaymentInstructionsQuery,
  validateTxHashParam,
  validateCreatePaymentIntent,
  validateVerifyPayment,
  validateSubmitTransaction,
} = require('../middleware/validate');
const { resolveSchool } = require('../middleware/schoolContext');
const idempotencyMiddleware = require('../middleware/idempotency');
const { auditContext } = require('../middleware/auditContext');
const { requireStepUp } = require('../middleware/stepUpMiddleware');
const {
  strictLimiter,
  verifyLimiter,
  syncLimiter,
  publicStudentLimiter,
} = require('../middleware/rateLimiter');

const router = express.Router();

// Idempotency middleware for critical payment endpoints that must fail-closed
// when the datastore becomes unreachable to prevent duplicate submissions.
const idempotency = idempotencyMiddleware({ criticalPaymentEndpoints: true });

/**
 * @swagger
 * /api/payments/instructions/{studentId}:
 *   get:
 *     summary: Get payment instructions for a student
 *     operationId: getPaymentInstructions
 *     tags:
 *       - Payments
 *     parameters:
 *       - in: path
 *         name: studentId
 *         required: true
 *         schema:
 *           type: string
 *         description: Student ID
 *       - in: query
 *         name: feeCategory
 *         required: false
 *         schema:
 *           type: string
 *           maxLength: 100
 *           pattern: '^[A-Za-z0-9_-]+$'
 *         description: Restrict the instructions to a single fee category
 *     responses:
 *       200:
 *         description: Payment instructions
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 walletAddress:
 *                   type: string
 *                 memo:
 *                   type: string
 *                 acceptedAssets:
 *                   type: array
 *       400:
 *         description: VALIDATION_ERROR - feeCategory is malformed
 *       404:
 *         description: STUDENT_NOT_FOUND - student does not exist, is deleted, or belongs to another school
 *       429:
 *         description: RATE_LIMITED - too many requests from this IP
 */

/**
 * @swagger
 * /api/payments/verify:
 *   post:
 *     summary: Verify a payment transaction
 *     operationId: verifyPayment
 *     tags:
 *       - Payments
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               txHash:
 *                 type: string
 *                 description: Stellar transaction hash
 *     responses:
 *       200:
 *         description: Payment verified
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Payment'
 *       400:
 *         description: Invalid transaction
 */

/**
 * @swagger
 * /api/payments/receipts/{schoolId}/{receiptId}/verify:
 *   get:
 *     summary: Verify the authenticity of a payment receipt
 *     operationId: verifyReceipt
 *     tags:
 *       - Payments
 *     parameters:
 *       - in: path
 *         name: schoolId
 *         required: true
 *         schema:
 *           type: string
 *         description: School ID embedded in the printed/emailed receipt
 *       - in: path
 *         name: receiptId
 *         required: true
 *         schema:
 *           type: string
 *         description: Receipt ID embedded in the printed/emailed receipt
 *     responses:
 *       200:
 *         description: Receipt verification result
 *       400:
 *         description: Malformed school or receipt ID
 *       404:
 *         description: Receipt not found
 */

/**
 * @swagger
 * /api/payments/sync:
 *   post:
 *     summary: Sync payments from Stellar blockchain
 *     operationId: syncAllPayments
 *     tags:
 *       - Payments
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Sync completed
 *       401:
 *         description: Unauthorized
 */

// No school context required
router.get("/verify/:txHash", requireSchoolAuth, validateTxHashParam, verifyLimiter, verifyTransactionHash);

// Receipt verification lives on a distinct path so it is not shadowed by
// "/verify/:txHash" above (which rejects non-hash params with 400).
// It is self-contained: the schoolId is carried in the URL so verification
// does not depend on resolveSchool / req.schoolId (#1956).
router.get(
  "/receipts/:schoolId/:receiptId/verify",
  publicStudentLimiter,
  verifyReceipt
);

// Deprecated alias for receipts printed before the schoolId was embedded in
// the verify URL. Do not silently accept it: older links must migrate to the
// self-contained school + receipt URL.
router.get("/receipts/:receiptId/verify", publicStudentLimiter, (req, res) => {
  res.status(410).json({
    error: 'This receipt verification link is obsolete',
    code: 'RECEIPT_VERIFY_LINK_OBSOLETE',
  });
});

// Validation runs BEFORE resolveSchool so missing-school requests still get
// proper 400 validation errors when the body itself is invalid.
// resolveSchool runs BEFORE idempotency so schoolId is available for tenant-scoped
// idempotency keys, preventing cross-tenant intent replay (#1522).
router.post(
  "/intent",
  validateCreatePaymentIntent,
  resolveSchool,
  idempotency,
  createPaymentIntent,
);
// /submit is a public relay for signed payment transactions. It is rate-limited
// per IP and per school, and idempotent (keyed by tx hash when no header is
// supplied) so client retries cannot cause duplicate processing (#1561).
router.post(
  "/submit",
  strictLimiter,
  validateSubmitTransaction,
  resolveSchool,
  idempotency,
  submitTransaction,
);

// Public payment instructions. Rate-limited per IP (publicStudentLimiter) to
// prevent enumeration of student IDs, and school context is resolved before
// the handler runs so the lookup is tenant-scoped (#1962).
router.get(
  "/instructions/:studentId",
  publicStudentLimiter,
  validateStudentIdParam,
  validatePaymentInstructionsQuery,
  resolveSchool,
  getPaymentInstructions,
);

// All remaining routes require school context
router.use(resolveSchool);

// Payment read endpoints require authentication
router.get("/", requireSchoolAuth(['owner', 'staff', 'read_only']), getAllPayments);
router.get("/summary", requireSchoolAuth(['owner', 'staff', 'read_only']), getPaymentSummary);
router.get("/accepted-assets", requireSchoolAuth(['owner', 'staff', 'read_only']), getAcceptedAssets);
router.get("/limits", requireSchoolAuth(['owner', 'staff', 'read_only']), getPaymentLimitsEndpoint);
router.get("/sync/status", requireSchoolAuth(['owner', 'staff', 'read_only']), getSyncStatus);
router.get("/events", requireSchoolAuth(['owner', 'staff', 'read_only']), streamPaymentEvents);
router.get("/overpayments", requireSchoolAuth(['owner', 'staff', 'read_only']), getOverpayments);
router.get("/suspicious", requireSchoolAuth(['owner', 'staff', 'read_only']), getSuspiciousPayments);
router.get("/pending", requireSchoolAuth(['owner', 'staff', 'read_only']), getPendingPayments);
router.get("/stuck", requireSchoolAuth(['owner', 'staff']), getStuckPayments);
router.get("/retry-queue", requireSchoolAuth(['owner', 'staff']), getRetryQueue);
router.get("/rates", requireSchoolAuth(['owner', 'staff', 'read_only']), getExchangeRates);
router.get("/dlq", requireSchoolAuth(['owner', 'staff']), getDeadLetterJobs);
// Super-admin view of the global dead-letter queue (all schools). School users
// are restricted to their own jobs by getDeadLetterJobs (#1768).
router.get("/dlq/admin", requireAdminAuth, getDeadLetterJobs);

router.post(
  "/verify",
  verifyLimiter,
  idempotency,
  validateVerifyPayment,
  verifyPayment,
);
// syncLimiter runs after auth: it keys on req.schoolId populated by auth
router.post("/sync", strictLimiter, requireSchoolAuth(['owner', 'staff']), syncLimiter, auditContext, syncAllPayments);
router.post("/finalize", requireSchoolAuth(['owner', 'staff']), auditContext, finalizePayments);
router.post("/dlq/:id/retry", requireSchoolAuth(['owner', 'staff']), auditContext, retryDeadLetterJob);
// Super-admin retry across schools; school users may only retry their own jobs.
router.post("/dlq/admin/:id/retry", requireAdminAuth, auditContext, retryDeadLetterJob);
router.get("/queue/:jobId", requireSchoolAuth(['owner', 'staff']), getQueueJobStatus);

// Refund listing routes must be registered before the parameterised
// "/:txHash/*" routes so they are not shadowed (#1594).
router.get("/refunds/school/list", requireSchoolAuth(['owner', 'staff', 'read_only']), getSchoolRefunds);

// Reconciliation reporting routes must also precede "/:txHash/*".
router.get("/reconciliation/reports", requireSchoolAuth(['owner', 'staff', 'read_only']), getReconciliationReports);
router.post("/reconciliation/report", requireSchoolAuth(['owner', 'staff']), auditContext, generateSchoolReconciliationReport);

// Admin status patches
router.patch("/bulk/status", requireSchoolAuth(['owner', 'staff']), auditContext, bulkUpdatePaymentStatus);
router.patch("/:txHash/status", requireSchoolAuth(['owner', 'staff']), validateTxHashParam, auditContext, updatePaymentStatus);
router.patch("/:txHash/suspicion-review", requireSchoolAuth(['owner', 'staff']), validateTxHashParam, auditContext, reviewSuspiciousPayment);
router.patch("/:txHash/correct-placeholder", requireSchoolAuth(['owner', 'staff']), validateTxHashParam, auditContext, correctPlaceholderPayment);

// Refund lifecycle
router.post("/:txHash/refund", requireSchoolAuth(['owner', 'staff']), validateTxHashParam, auditContext, initiatePaymentRefund);
// Approving and completing a refund moves money out: both need a recent step-up (#2171).
router.post("/refunds/:refundId/approve", requireSchoolAuth(['owner', 'staff']), auditContext, requireStepUp(), approvePaymentRefund);
router.post("/refunds/:refundId/reject", requireSchoolAuth(['owner', 'staff']), auditContext, rejectPaymentRefund);
router.post("/refunds/:refundId/complete", requireSchoolAuth(['owner', 'staff']), auditContext, requireStepUp(), completePaymentRefund);
router.get("/:txHash/refunds", requireSchoolAuth(['owner', 'staff', 'read_only']), validateTxHashParam, getPaymentRefunds);

// Payment locking
router.post("/:paymentId/lock", requireSchoolAuth(['owner', 'staff']), auditContext, lockPaymentForUpdate);
router.post("/:paymentId/unlock", requireSchoolAuth(['owner', 'staff']), auditContext, unlockPayment);

// Receipt generation
router.post("/:txHash/receipt", requireSchoolAuth(['owner', 'staff']), validateTxHashParam, auditContext, generateReceipt);

// Student-scoped payment listing
// Mounted before /:studentId. Balance is a two-segment path, so it cannot be
// matched by /:studentId; the frontend calls it for every student (issue #2026).
router.get("/balance/:studentId", requireSchoolAuth(['owner', 'staff', 'read_only']), validateStudentIdParam, getStudentBalance);

router.get("/:studentId", validateStudentIdParam, requireSchoolAuth(['owner', 'staff', 'read_only']), getStudentPayments);
module.exports = router;
