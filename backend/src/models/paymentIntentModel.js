"use strict";

const mongoose = require("mongoose");
const tenantScope = require('../plugins/tenantScope');

const paymentIntentSchema = new mongoose.Schema(
  {
    schoolId: { type: String, required: true, index: true },
    studentId: { type: String, required: true },
    amount: { type: Number, required: true },
    // Currency the intent's `amount` is denominated in (#1974). Defaults from
    // the school's fee currency when not supplied by the caller.
    feeCurrency: { type: String, default: null, uppercase: true, trim: true },
    // Issue #1804 — locked quote per accepted asset. Each entry records the
    // rate (feeCurrency per 1 asset unit), the amount due in that asset, and
    // when the quote expires. Payments inside the window are credited at the
    // quoted rate.
    quotes: [
      {
        _id: false,
        assetCode: { type: String, required: true, uppercase: true, trim: true },
        amount: { type: Number, required: true },
        rate: { type: Number, required: true },
        rateSource: { type: String, default: null },
        feeCurrency: { type: String, uppercase: true, trim: true, default: null },
        feeAmount: { type: Number, default: null },
        expiresAt: { type: Date, required: true },
      },
    ],
    quoteExpiresAt: { type: Date, default: null },
    feeCategory: { type: String, default: null },
    memo: { type: String, required: true },
    status: {
      type: String,
      enum: ["pending", "completed", "expired"],
      default: "pending",
    },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

paymentIntentSchema.index({ schoolId: 1, studentId: 1 });
paymentIntentSchema.index({ schoolId: 1, status: 1 });
// Lookup intent by memo during payment sync
paymentIntentSchema.index({ schoolId: 1, memo: 1, status: 1 });
// Memos are only required to be unique within a school, not globally — two
// schools can legitimately produce the same memo (#1202).
paymentIntentSchema.index({ schoolId: 1, memo: 1 }, { unique: true });
// Cleanup / TTL queries on expired intents
paymentIntentSchema.index({ status: 1, expiresAt: 1 });
// Compound index for active intent lookup: { studentId, schoolId, expiresAt }
// Optimizes createPaymentIntent's findOne query for checking existing active intents
paymentIntentSchema.index({ studentId: 1, schoolId: 1, expiresAt: 1 });
// TTL index — MongoDB automatically deletes documents after PAYMENT_INTENT_TTL_SECONDS.
// Default: 86400 seconds (24 hours). Override via PAYMENT_INTENT_TTL_SECONDS env var.
// Migration 006 applies this index to existing collections.
paymentIntentSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: parseInt(process.env.PAYMENT_INTENT_TTL_SECONDS || '86400', 10) }
);

paymentIntentSchema.plugin(tenantScope, { modelName: 'PaymentIntent' });

module.exports = mongoose.model("PaymentIntent", paymentIntentSchema);
