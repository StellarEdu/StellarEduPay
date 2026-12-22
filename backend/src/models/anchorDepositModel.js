'use strict';

/**
 * Anchor deposit model (Issue #2261).
 *
 * Persists SEP-24 anchor deposit poll state so in-flight deposits survive
 * restarts and failovers. The polling loop is driven by a cluster-wide leased
 * job: `leaseOwner` / `leaseExpiresAt` guarantee that only one worker polls a
 * given deposit per interval, and `nextPollAt` records when the next poll is
 * due.
 */

const mongoose = require('mongoose');

const anchorDepositSchema = new mongoose.Schema(
  {
    schoolId: { type: String, required: true, index: true },
    studentId: { type: String, required: true },
    anchorId: { type: String, required: true },
    anchorTxId: { type: String, required: true, unique: true },
    sep24Url: { type: String, default: null },
    status: {
      type: String,
      enum: ['pending', 'completed', 'error', 'refunded', 'abandoned'],
      default: 'pending',
    },
    attempts: { type: Number, default: 0 },
    stellarTxHash: { type: String, default: null },
    lastPolledAt: { type: Date, default: null },
    nextPollAt: { type: Date, default: null },
    // Cluster-wide lease: only the holder of a non-expired lease may poll.
    leaseOwner: { type: String, default: null },
    leaseExpiresAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Drives the repeatable poll job: find due, still-pending deposits.
anchorDepositSchema.index({ status: 1, nextPollAt: 1 });
anchorDepositSchema.index({ schoolId: 1, status: 1 });

module.exports = mongoose.model('AnchorDeposit', anchorDepositSchema);
