'use strict';

const mongoose = require('mongoose');
const tenantScope = require('../plugins/tenantScope');

/**
 * ParentAccessToken — a revocable, expiring grant behind a parent portal
 * magic link (#1637).
 *
 * The link itself carries a signed JWT whose `jti` is `tokenId`; this record
 * is what makes the link revocable and scopes it to one school and to the
 * listed students. Only a SHA-256 hash of the JWT is stored, so a database
 * read alone cannot be replayed as a link.
 */
const parentAccessTokenSchema = new mongoose.Schema(
  {
    schoolId:   { type: String, required: true, index: true },
    tokenId:    { type: String, required: true },
    tokenHash:  { type: String, required: true, select: false },

    // Students this link can see. Always within schoolId.
    studentIds: {
      type: [String],
      required: true,
      validate: { validator: (v) => Array.isArray(v) && v.length > 0, message: 'At least one student is required' },
    },
    // Blind index of the parent email the link was issued for (no plaintext).
    parentEmailHash: { type: String, default: null },

    expiresAt:  { type: Date, required: true },
    revokedAt:  { type: Date, default: null },
    revokedBy:  { type: String, default: null },
    revokeReason: { type: String, default: null, maxlength: 500 },

    createdBy:  { type: String, required: true }, // staff user id, or 'system'
    lastUsedAt: { type: Date, default: null },
    useCount:   { type: Number, default: 0 },

    // Per-device binding (#1958). The magic link is exchanged once per device
    // for a short-lived session; the device that redeemed it is recorded here
    // so staff can list and revoke individual devices.
    deviceId:    { type: String, default: null },
    deviceLabel: { type: String, default: null, maxlength: 200 },
    deviceFirstSeenAt: { type: Date, default: null },
    deviceLastSeenAt:  { type: Date, default: null },
    deviceRevokedAt:   { type: Date, default: null },
    deviceRevokedBy:   { type: String, default: null },
    deviceRevokeReason: { type: String, default: null, maxlength: 500 },

    // Every device that exchanged this link for a session (#2185). The service
    // layer (exchangeParentToken / verifyParentSession / revokeParentDevice)
    // reads and writes this array; without it in the schema, strict mode
    // silently dropped every device write and no session could be verified.
    devices: {
      type: [
        new mongoose.Schema(
          {
            deviceId:     { type: String, required: true, maxlength: 128 },
            userAgent:    { type: String, default: null, maxlength: 256 },
            lastUsedAt:   { type: Date, default: null },
            revokedAt:    { type: Date, default: null },
            revokedBy:    { type: String, default: null },
            revokeReason: { type: String, default: null, maxlength: 500 },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
  },
  { timestamps: true }
);

parentAccessTokenSchema.index({ schoolId: 1, tokenId: 1 }, { unique: true });
parentAccessTokenSchema.index({ schoolId: 1, studentIds: 1, revokedAt: 1 });
// Device lookup and per-device revocation (#1958).
parentAccessTokenSchema.index({ schoolId: 1, deviceId: 1 });
parentAccessTokenSchema.index({ schoolId: 1, deviceRevokedAt: 1 });
// Purge records 30 days after they expire; an expired link is useless anyway.
parentAccessTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

parentAccessTokenSchema.methods.isActive = function isActive(now = new Date()) {
  return !this.revokedAt && this.expiresAt > now;
};

parentAccessTokenSchema.methods.isDeviceActive = function isDeviceActive(now = new Date()) {
  return this.isActive(now) && !this.deviceRevokedAt;
};

parentAccessTokenSchema.plugin(tenantScope, { modelName: 'ParentAccessToken' });

module.exports = mongoose.model('ParentAccessToken', parentAccessTokenSchema);
