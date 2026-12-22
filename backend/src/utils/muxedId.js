'use strict';

/**
 * Deterministic muxed account ID derivation (#1805, CAP-27 / SEP-23).
 *
 * A muxed account encodes a 64-bit ID in an M… address. StellarEduPay derives
 * that ID deterministically from (schoolId, studentId) so the same student
 * always gets the same destination address and no database lookup is needed
 * to regenerate it.
 *
 * Only Node's crypto module is used here so the Student model can import this
 * without pulling in the Stellar SDK.
 */

const crypto = require('crypto');

const MAX_MUXED_ID = (1n << 64n) - 1n;

/**
 * Derive a deterministic 64-bit muxed ID from (schoolId, studentId).
 * Returns a decimal string (Stellar uses unsigned 64-bit IDs).
 *
 * @param {string} schoolId
 * @param {string} studentId
 * @returns {string}
 */
function deriveMuxedId(schoolId, studentId) {
  const digest = crypto
    .createHash('sha256')
    .update(`muxed:${String(schoolId)}:${String(studentId)}`)
    .digest();

  let id = 0n;
  for (let i = 0; i < 8; i += 1) {
    id = (id << 8n) | BigInt(digest[i]);
  }
  // Avoid 0 so an address is never confused with a bare G address.
  if (id === 0n) id = 1n;
  return id.toString();
}

/**
 * Normalise an ID from Horizon (`to_muxed_id`) to a canonical decimal string.
 * Returns null when the value is absent or outside the uint64 range.
 *
 * @param {string|number|bigint|null|undefined} value
 * @returns {string|null}
 */
function normalizeMuxedId(value) {
  if (value === null || value === undefined || value === '') return null;
  let id;
  try {
    id = BigInt(String(value).trim());
  } catch {
    return null;
  }
  if (id < 0n || id > MAX_MUXED_ID) return null;
  return id.toString();
}

module.exports = {
  MAX_MUXED_ID,
  deriveMuxedId,
  normalizeMuxedId,
};
