'use strict';

const mongoose = require('mongoose');
const softDelete = require('../utils/softDelete');
const tenantScope = require('../plugins/tenantScope');
const { encryptStudentPii, decryptStudentPii, hashParentEmail } = require('../services/studentPiiEncryption');
const { deriveMuxedId } = require('../utils/muxedId');

const feeCategorySchema = new mongoose.Schema(
  {
    category: { type: String, required: true },
    amount: { type: Number, required: true, min: [0, 'Fee amount cannot be negative'] },
    // #1974 — unit in which `amount`/`totalPaid`/`remainingBalance` are denominated.
    // Defaults from the school's feeCurrency when not supplied.
    feeCurrency: { type: String, default: null, trim: true, uppercase: true },
    paid: { type: Boolean, default: false },
    totalPaid: { type: Number, default: 0 },
    remainingBalance: { type: Number, default: null },
    paymentDeadline: { type: Date, default: null },
  },
  { _id: false }
);

const studentSchema = new mongoose.Schema(
  {
    schoolId: { type: String, required: true },
    studentId: { type: String, required: true, maxlength: [28, 'studentId must not exceed 28 characters (Stellar memo limit)'] },
    // #1805 — deterministic SEP-23/CAP-27 muxed account ID derived from
    // (schoolId, studentId). Payments to the student's M… address are credited
    // without a memo.
    muxedId: { type: String, default: null, index: true },
    studentIdLower: { type: String, required: true, select: false },
    name: { type: String, required: true },
    nameLower: { type: String, required: true, select: false },
    class: { type: String, required: true, index: true },
    academicYear: { type: String },
    feeAmount: { type: Number, required: true, min: [0, 'Fee amount cannot be negative'] },
    // #1974 — currency/asset in which feeAmount and the fees[] amounts are denominated.
    // Defaults from school.feeCurrency; never mix currencies in a single balance.
    feeCurrency: { type: String, default: null, trim: true, uppercase: true },
    // #1937 — bumped by POST /students/:id/pay-link/revoke. Pay-link tokens carry
    // the version they were issued at and are rejected once it moves on.
    linkVersion: { type: Number, default: 0, min: 0 },
    fees: { type: [feeCategorySchema], default: [] },
    paymentDeadline: { type: Date, default: null },
    feePaid: { type: Boolean, default: false },
    totalPaid: { type: Number, default: 0 },
    remainingBalance: { type: Number, default: null },

    /**
     * Cumulative amount of manual partial-credit adjustments applied by admins.
     * This is a first-class ledger value: the consistency and reconciliation
     * jobs must add it to the raw payment sum when computing the expected
     * balance, so admin-applied credits are never treated as drift and silently
     * reverted. The running total is enforced to never be negative at the
     * application level (see adjustStudentCredit endpoint).
     */
    creditAdjustments: { type: Number, default: 0 },

    // Parent contact for fee reminders — encrypted at rest (issue #1480), see
    // pre('save')/post('init') hooks below and studentPiiEncryption.js.
    parentEmail: { type: String, default: null, trim: true, lowercase: true },
    parentPhone: { type: String, default: null, trim: true },
    // Deterministic blind-index hash of parentEmail, used for exact-match
    // lookups (e.g. suppression-list opt-out) since the encrypted value uses
    // a random IV and isn't matchable across records.
    //
    // SECURITY: this blind index allows offline guessing of parent emails, so
    // it must NEVER be returned by list/read endpoints. `select: false` keeps
    // it out of query results unless a caller explicitly re-selects it (only
    // suppression/opt-out lookups should do so), and the toJSON/toObject
    // transforms below strip it defensively.
    parentEmailHash: { type: String, default: null, index: true, select: false },

    // Reminder tracking
    lastReminderSentAt: { type: Date, default: null },
    reminderCount: { type: Number, default: 0 },
    reminderOptOut: { type: Boolean, default: false },
    parentEmailSuppressed: { type: Boolean, default: false },
    parentEmailSuppressionReason: { type: String, default: null },
    parentEmailSuppressedAt: { type: Date, default: null },
    lastEmailDeliveryStatus: { type: String, enum: ['queued', 'sent', 'failed', 'delivered', 'opened', 'bounced', 'complaint', 'skipped'], default: null },
    lastEmailDeliveryAt: { type: Date, default: null },

    /**
     * Academic period to which the current reminderCount applies.
     * Reset reminderCount when a new fee period begins (e.g. "2025-2026").
     * Prevents a perpetually-unpaid fee from generating endless reminders
     * across multiple academic years.
     */
    reminderPeriod: { type: String, default: null },

    // Dispute hold — set to true when an active dispute is opened for this
    // student's payment. Suppresses automated reminders and downstream
    // automation until the dispute is resolved or rejected.
    disputeHold: { type: Boolean, default: false, index: true },

    // Audit fields
    dateOfBirth: { type: Date },
    gender: { type: String },
    parentName: { type: String },
    contactNumber: { type: String },

    // Soft Delete
    deletedAt: { type: Date, default: null, index: true },

    version: { type: Number, default: 0 },
    lastPaymentAt: { type: Date, default: null },
    lastPaymentHash: { type: String, default: null },
    lastTransactionAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: (doc, ret) => {
        // Never serialize the parent email blind index (see parentEmailHash).
        delete ret.parentEmailHash;
        return ret;
      },
    },
    toObject: {
      virtuals: true,
      transform: (doc, ret) => {
        delete ret.parentEmailHash;
        return ret;
      },
    },
  }
);

// Apply soft delete utility
softDelete(studentSchema);
studentSchema.plugin(tenantScope, { modelName: 'Student' });

// isOverdue: true when a deadline is set, the fee is unpaid, and the deadline has passed
studentSchema.virtual('isOverdue').get(function () {
  return !this.feePaid && this.paymentDeadline != null && new Date() > this.paymentDeadline;
});

// Resolve the currency a fee entry is denominated in, falling back to the
// student-level currency. Returns null when unknown.
function resolveFeeCurrency(fee, studentCurrency) {
  return (fee && fee.feeCurrency) || studentCurrency || null;
}

// Virtual to compute total fee amount from fees array.
// Asset-aware (#1974): amounts in different currencies are never summed.
// Returns a number when all entries share one currency (or none is set),
// otherwise an object keyed by currency.
studentSchema.virtual('totalFeeAmount').get(function () {
  if (this.fees && this.fees.length > 0) {
    const totals = {};
    let hasCurrency = false;
    for (const fee of this.fees) {
      const currency = resolveFeeCurrency(fee, this.feeCurrency);
      if (currency) hasCurrency = true;
      const key = currency || '__none__';
      totals[key] = (totals[key] || 0) + (fee.amount || 0);
    }
    const keys = Object.keys(totals);
    if (!hasCurrency || keys.length === 1) {
      return keys.length === 1 ? totals[keys[0]] : 0;
    }
    return totals;
  }
  return this.feeAmount || 0;
});

// Virtual to compute total paid from fees array.
// Asset-aware (#1974): amounts in different currencies are never summed.
// Returns a number when all entries share one currency (or none is set),
// otherwise an object keyed by currency.
studentSchema.virtual('totalPaidFromFees').get(function () {
  if (this.fees && this.fees.length > 0) {
    const totals = {};
    let hasCurrency = false;
    for (const fee of this.fees) {
      const currency = resolveFeeCurrency(fee, this.feeCurrency);
      if (currency) hasCurrency = true;
      const key = currency || '__none__';
      totals[key] = (totals[key] || 0) + (fee.totalPaid || 0);
    }
    const keys = Object.keys(totals);
    if (!hasCurrency || keys.length === 1) {
      return keys.length === 1 ? totals[keys[0]] : 0;
    }
    return totals;
  }
  return this.totalPaid || 0;
});

studentSchema.index({ schoolId: 1, studentId: 1 }, { unique: true, name: 'schoolId_1_studentId_1' });
studentSchema.index({ schoolId: 1, class: 1 });
studentSchema.index({ schoolId: 1, feePaid: 1 });
studentSchema.index({ schoolId: 1, deletedAt: 1, createdAt: -1 }, { name: 'student_list_by_school' });
studentSchema.index({ schoolId: 1, deletedAt: 1, feePaid: 1, totalPaid: 1 }, { name: 'student_payment_status_by_school' });
studentSchema.index({ schoolId: 1, deletedAt: 1, nameLower: 1 }, { name: 'student_name_prefix_by_school' });
studentSchema.index({ schoolId: 1, deletedAt: 1, studentIdLower: 1 }, { name: 'student_id_prefix_by_school' });
studentSchema.index({ schoolId: 1, deletedAt: 1, feePaid: 1, paymentDeadline: 1 }, { name: 'student_overdue_by_school' });
studentSchema.index({ schoolId: 1, deletedAt: 1, feePaid: 1, reminderOptOut: 1, parentEmail: 1 }, { name: 'student_email_reminders_by_school' });
studentSchema.index({ schoolId: 1, deletedAt: 1, feePaid: 1, reminderOptOut: 1, parentPhone: 1 }, { name: 'student_phone_reminders_by_school' });

function setSearchKeys(student) {
  student.nameLower = String(student.name || '').trim().toLowerCase();
  student.studentIdLower = String(student.studentId || '').trim().toLowerCase();
}

studentSchema.pre('validate', function (next) {
  setSearchKeys(this);
  if (this.schoolId && this.studentId) {
    this.muxedId = deriveMuxedId(this.schoolId, this.studentId);
  }
  next();
});

studentSchema.pre('insertMany', function (next, docs) {
  for (const doc of docs || []) {
    setSearchKeys(doc);
    if (doc.schoolId && doc.studentId) doc.muxedId = deriveMuxedId(doc.schoolId, doc.studentId);
  }
  next();
});

// ── Parent contact PII encryption at rest — Issue #1480 ─────────────────────
// Encrypt parentEmail/parentPhone before persisting, then decrypt them back
// onto the in-memory document so callers (controllers, reminder/email
// services) keep working with plaintext. Both operations are no-ops when
// STUDENT_PII_ENCRYPTION_KEY is not set.

studentSchema.pre('save', function (next) {
  if (this.isModified('parentEmail') && this.parentEmail != null) {
    this.parentEmailHash = hashParentEmail(this.parentEmail);
    this.parentEmail = encryptStudentPii(this.parentEmail);
  }
  if (this.isModified('parentPhone') && this.parentPhone != null) {
    this.parentPhone = encryptStudentPii(this.parentPhone);
  }
  next();
});

studentSchema.post('save', function () {
  if (this.parentEmail != null) this.parentEmail = decryptStudentPii(this.parentEmail);
  if (this.parentPhone != null) this.parentPhone = decryptStudentPii(this.parentPhone);
});

// Decrypt after loading from DB so callers always receive plaintext.
studentSchema.post('init', function () {
  if (this.parentEmail != null) this.parentEmail = decryptStudentPii(this.parentEmail);
  if (this.parentPhone != null) this.parentPhone = decryptStudentPii(this.parentPhone);
});

studentSchema.pre('save', async function () {
  // Archive overflow fee entries before computing totals.
  // When the array exceeds STUDENT_FEE_HISTORY_CAP, the oldest entries are
  // moved to StudentFeeHistory so the document stays compact.
  const CAP = parseInt(process.env.STUDENT_FEE_HISTORY_CAP, 10) || 100;
  if (this.fees && this.fees.length > CAP) {
    const overflow = this.fees.length - CAP;
    const toArchive = this.fees.splice(0, overflow);
    try {
      const StudentFeeHistory = require('./studentFeeHistoryModel');
      await StudentFeeHistory.insertMany(
        toArchive.map(fee => ({
          schoolId:        this.schoolId,
          studentId:       this.studentId,
          category:        fee.category,
          amount:          fee.amount,
          paid:            fee.paid,
          totalPaid:       fee.totalPaid,
          remainingBalance:fee.remainingBalance,
          paymentDeadline: fee.paymentDeadline,
        }))
      );
    } catch (archiveErr) {
      // Log but don't abort the save — active record integrity takes priority.
      const logger = require('../utils/logger').child('StudentModel');
      logger.error('Failed to archive fee history', { error: archiveErr.message });
    }
  }

  // Sync feeAmount with fees array for backward compatibility
  if (this.fees && this.fees.length > 0) {
    // #1974 — default each fee entry's currency from the student/school currency
    // so per-student fee amounts always carry a unit.
    this.fees.forEach(fee => {
      if (!fee.feeCurrency) fee.feeCurrency = this.feeCurrency || null;
    });

    this.feeAmount = this.fees.reduce((sum, fee) => sum + (fee.amount || 0), 0);

    // Update individual fee remaining balances
    this.fees.forEach(fee => {
      fee.remainingBalance = Math.max(0, fee.amount - (fee.totalPaid || 0));
      fee.paid = (fee.totalPaid || 0) >= fee.amount;
    });

    // Update top-level totals
    this.totalPaid = this.fees.reduce((sum, fee) => sum + (fee.totalPaid || 0), 0);
    this.remainingBalance = Math.max(0, this.feeAmount - this.totalPaid);
    this.feePaid = this.fees.every(fee => fee.paid);
  }
});

module.exports = mongoose.model('Student', studentSchema);
