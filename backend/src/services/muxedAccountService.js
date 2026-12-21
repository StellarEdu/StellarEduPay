'use strict';

/**
 * Muxed account attribution service (#1805).
 *
 * Each student gets a deterministic M… destination derived from
 * (schoolId, studentId) and the school's G… wallet address. Payments sent to
 * that M… address are attributed to the student even with no memo. Memo
 * matching is kept as a compatibility fallback.
 */

const StellarSdk = require('@stellar/stellar-sdk');
const {
  MAX_MUXED_ID,
  deriveMuxedId,
  normalizeMuxedId,
} = require('../utils/muxedId');

const MAX_FALLBACK_CANDIDATES = 500;

/**
 * Encode an M… address for a school G… account and a 64-bit muxed ID.
 *
 * @param {string} schoolAddress G… account
 * @param {string|number|bigint} muxedId
 * @returns {string|null} M… address, or null when inputs are invalid
 */
function deriveMuxedAddress(schoolAddress, muxedId) {
  if (!schoolAddress) return null;
  const id = normalizeMuxedId(muxedId);
  if (!id) return null;
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(schoolAddress)) return null;

  const raw = Buffer.from(StellarSdk.StrKey.decodeEd25519PublicKey(schoolAddress));
  if (raw.length !== 32) return null;

  const buf = Buffer.alloc(40);
  raw.copy(buf, 0);

  let remaining = BigInt(id);
  const idBytes = Buffer.alloc(8);
  for (let i = 7; i >= 0; i -= 1) {
    idBytes[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  idBytes.copy(buf, 32);

  return StellarSdk.StrKey.encodeMed25519PublicKey(buf);
}

/**
 * Derive both the muxed ID and M… address for a student.
 *
 * @param {string} schoolAddress
 * @param {string} schoolId
 * @param {string} studentId
 * @returns {{muxedId: string, muxedAddress: string|null}}
 */
function deriveStudentMuxedAddress(schoolAddress, schoolId, studentId) {
  const muxedId = deriveMuxedId(schoolId, studentId);
  return {
    muxedId,
    muxedAddress: deriveMuxedAddress(schoolAddress, muxedId),
  };
}

/**
 * Base G… address of an M… address, or the input itself when already G….
 */
function getBaseAddress(address) {
  if (!address || typeof address !== 'string') return null;
  if (!address.startsWith('M')) return address;
  try {
    const raw = Buffer.from(StellarSdk.StrKey.decodeMed25519PublicKey(address));
    if (raw.length !== 40) return null;
    return StellarSdk.StrKey.encodeEd25519PublicKey(raw.subarray(0, 32));
  } catch {
    return null;
  }
}

/**
 * Read the muxed ID from a raw or normalised Horizon payment operation.
 */
function getOpMuxedId(op) {
  if (!op) return null;
  return normalizeMuxedId(op.to_muxed_id ?? op.toMuxedId ?? op.muxedId ?? null);
}

/**
 * Read the muxed destination address from an operation, if any.
 */
function getOpMuxedAddress(op) {
  if (!op) return null;
  if (typeof op.to_muxed === 'string' && op.to_muxed.startsWith('M')) return op.to_muxed;
  if (typeof op.toMuxed === 'string' && op.toMuxed.startsWith('M')) return op.toMuxed;
  if (typeof op.to === 'string' && op.to.startsWith('M')) return op.to;
  return null;
}

/**
 * True when an operation pays the given school wallet, either directly (G…)
 * or through a muxed destination whose base account is the wallet.
 */
function isDestinationForWallet(op, walletAddress) {
  if (!op) return false;
  if (!walletAddress) return true;
  if (op.to === walletAddress) return true;
  if (typeof op.to === 'string' && op.to.startsWith('M')) {
    return getBaseAddress(op.to) === walletAddress;
  }
  return false;
}

/**
 * Find the student a muxed ID belongs to within a school.
 *
 * First looks for a stored Student.muxedId (new documents populate it on
 * save). Existing documents without the field are checked by deriving their
 * ID (bounded to MAX_FALLBACK_CANDIDATES) and persisted on a match.
 *
 * @param {string} schoolId
 * @param {string|number|bigint} muxedId
 * @returns {Promise<object|null>}
 */
async function findStudentByMuxedId(schoolId, muxedId) {
  const id = normalizeMuxedId(muxedId);
  if (!id) return null;

  const Student = require('../models/studentModel');
  const query = schoolId ? { schoolId, muxedId: id } : { muxedId: id };
  let student = await Student.findOne(query);
  if (student) return student;

  // Fallback for students created before the field was populated.
  const candidatesQuery = schoolId
    ? { schoolId, $or: [{ muxedId: { $exists: false } }, { muxedId: null }] }
    : { $or: [{ muxedId: { $exists: false } }, { muxedId: null }] };
  const candidates =
    typeof Student.find === 'function'
      ? await Student.find(candidatesQuery).limit(MAX_FALLBACK_CANDIDATES)
      : [];
  for (const candidate of candidates || []) {
    if (!candidate || !candidate.studentId) continue;
    const derived = deriveMuxedId(candidate.schoolId || schoolId, candidate.studentId);
    if (derived === id) {
      if (typeof Student.updateOne === 'function' && candidate._id) {
        await Student.updateOne(
          { _id: candidate._id },
          { $set: { muxedId: derived } },
        ).catch(() => {});
      }
      return candidate;
    }
  }
  return null;
}

module.exports = {
  MAX_MUXED_ID,
  deriveMuxedId,
  normalizeMuxedId,
  deriveMuxedAddress,
  deriveStudentMuxedAddress,
  getBaseAddress,
  getOpMuxedId,
  getOpMuxedAddress,
  isDestinationForWallet,
  findStudentByMuxedId,
};
