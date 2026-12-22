'use strict';

/**
 * ClaimableBalance (#1806) — a payment sent to a school wallet through a
 * Stellar claimable balance (CAP-23). The balance is visible and attributable
 * before it is claimed, but the student is credited only after the claim
 * succeeds.
 */

const mongoose = require('mongoose');
const tenantScope = require('../plugins/tenantScope');

const claimableBalanceSchema = new mongoose.Schema(
  {
    schoolId: { type: String, required: true, index: true },
    balanceId: { type: String, required: true },
    assetCode: { type: String, default: 'XLM' },
    assetType: { type: String, default: 'native' },
    assetIssuer: { type: String, default: null },
    amount: { type: Number, required: true },
    sponsor: { type: String, default: null },
    claimant: { type: String, default: null },
    muxedId: { type: String, default: null },
    muxedAddress: { type: String, default: null },
    memo: { type: String, default: null },
    studentId: { type: String, default: null },
    studentDeleted: { type: Boolean, default: false },
    claimants: { type: mongoose.Schema.Types.Mixed, default: [] },
    predicate: { type: mongoose.Schema.Types.Mixed, default: null },
    expiresAt: { type: Date, default: null },
    status: {
      type: String,
      enum: ['pending', 'claimed', 'credited', 'expired'],
      default: 'pending',
    },
    source: { type: String, default: null },
    creatingTxHash: { type: String, default: null },
    claimTxHash: { type: String, default: null },
    claimedAt: { type: Date, default: null },
    creditedAt: { type: Date, default: null },
    alertSentAt: { type: Date, default: null },
    paymentTxHash: { type: String, default: null },
  },
  { timestamps: true },
);

claimableBalanceSchema.index({ schoolId: 1, balanceId: 1 }, { unique: true });
claimableBalanceSchema.index({ schoolId: 1, status: 1 });
claimableBalanceSchema.index({ schoolId: 1, expiresAt: 1 });

claimableBalanceSchema.plugin(tenantScope, { modelName: 'ClaimableBalance' });

module.exports = mongoose.model('ClaimableBalance', claimableBalanceSchema);
