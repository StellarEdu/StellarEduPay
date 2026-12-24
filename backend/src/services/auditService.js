'use strict';

const crypto = require('crypto');
const AuditLog = require('../models/auditLogModel');
const SystemConfig = require('../models/systemConfigModel');
const logger = require('../utils/logger');

// HMAC key for entry hashes. Falls back to JWT_SECRET so no new env var is
// required; operators can add AUDIT_HMAC_KEY to isolate the secret.
const HMAC_KEY = process.env.AUDIT_HMAC_KEY || process.env.JWT_SECRET || 'audit-integrity-key';

// In-process failure counter — reset on restart
let _auditFailureCount = 0;

function getAuditHealth() {
  return {
    status: _auditFailureCount === 0 ? 'ok' : 'degraded',
    recentFailures: _auditFailureCount,
  };
}

function _resetAuditFailureCount() {
  _auditFailureCount = 0;
}

/**
 * Canonical JSON serialisation: keys sorted, Dates and ObjectIds encoded
 * explicitly so the hash is stable across a round-trip through MongoDB.
 */
function _canonicalize(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return { $date: value.toISOString() };
  if (Array.isArray(value)) return value.map(_canonicalize);
  if (typeof value === 'object') {
    // ObjectId (and similar) expose toHexString; encode explicitly.
    if (typeof value.toHexString === 'function') return { $oid: value.toHexString() };
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = _canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function _canonicalStringify(value) {
  return JSON.stringify(_canonicalize(value));
}

/**
 * Compute a deterministic HMAC-SHA256 over the canonical fields of an entry.
 * prevHash is included so any modification to the chain is detectable.
 */
function _computeEntryHash(fields) {
  const canonical = _canonicalStringify({
    schoolId:     fields.schoolId,
    action:       fields.action,
    performedBy:  fields.performedBy,
    targetId:     fields.targetId,
    targetType:   fields.targetType,
    details:      fields.details,
    result:       fields.result,
    errorMessage: fields.errorMessage ?? null,
    ipAddress:    fields.ipAddress ?? null,
    prevHash:     fields.prevHash ?? null,
    createdAt:    fields.createdAt instanceof Date ? fields.createdAt.toISOString() : fields.createdAt,
  });
  return crypto.createHmac('sha256', HMAC_KEY).update(canonical).digest('hex');
}

/**
 * Atomically reserve the next sequence number for a school and return the
 * previous entry's hash. Serialises concurrent appends per school so the
 * chain cannot fork.
 */
async function _reserveSequence(schoolId) {
  // #2233 — the counter lives in its own `auditcounters` collection. Upserting
  // into `auditlogs` itself created a stray document that collided with the
  // unique { schoolId, seq } index on every subsequent append (E11000).
  const counters = AuditLog.db.collection('auditcounters');
  const counter = await counters.findOneAndUpdate(
    { _id: `audit:${schoolId}` },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return counter.seq;
}

/**
 * Fetch the entryHash of the entry with the given seq for the school.
 */
async function _getHashAtSeq(schoolId, seq) {
  if (seq <= 0) return null;
  const prev = await AuditLog.findOne({ schoolId, seq })
    .select('entryHash')
    .lean()
    .bypassTenantScope();
  return prev ? (prev.entryHash || null) : null;
}

/**
 * logAudit — append-only audit entry with hash chain.
 *
 * Never throws; audit failure must not break the primary operation.
 */
async function logAudit({
  schoolId,
  action,
  performedBy,
  targetId,
  targetType,
  details = {},
  result = 'success',
  errorMessage = null,
  ipAddress = null,
  userAgent = null,
  severity = null,
}) {
  const MAX_RETRIES = 5;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    try {
      const seq = await _reserveSequence(schoolId);
      const prevHash = await _getHashAtSeq(schoolId, seq - 1);
      const createdAt = new Date();

      const entryHash = _computeEntryHash({
        schoolId, action, performedBy, targetId, targetType,
        details, result, errorMessage, ipAddress, prevHash, createdAt,
      });

      await AuditLog.create({
        schoolId,
        seq,
        action,
        performedBy,
        targetId,
        targetType,
        details,
        result,
        errorMessage,
        ipAddress,
        userAgent,
        ...(severity ? { severity } : {}),
        prevHash,
        entryHash,
        createdAt,
      });
      return;
    } catch (err) {
      // Duplicate { schoolId, seq } — another writer won the race; retry.
      if (err && err.code === 11000 && attempt < MAX_RETRIES - 1) continue;
      _auditFailureCount += 1;
      logger.error('AUDIT_LOG_FAILURE', { err, schoolId, action });
      return;
    }
  }
}

const MAX_PAGE_SIZE = 200;

/**
 * Decode a cursor token or return null if invalid.
 * Cursor format: base64-encoded JSON { createdAt, _id }
 */
function _decodeCursor(cursorToken) {
  if (!cursorToken) return null;
  try {
    const json = Buffer.from(cursorToken, 'base64').toString('utf-8');
    const obj = JSON.parse(json);
    return obj.createdAt && obj._id ? obj : null;
  } catch {
    return null;
  }
}

/**
 * Encode a cursor token from an audit log entry.
 */
function _encodeCursor(entry) {
  return Buffer.from(JSON.stringify({
    createdAt: entry.createdAt,
    _id: entry._id,
  })).toString('base64');
}

async function getAuditLogs(filters = {}) {
  const {
    schoolId, action, targetType, performedBy, result, search,
    startDate, endDate, cursor, page = 1, limit = 50,
  } = filters;

  const baseQuery = { schoolId };
  if (action) baseQuery.action = action;
  if (targetType) baseQuery.targetType = targetType;
  if (performedBy) baseQuery.performedBy = performedBy;
  if (result) baseQuery.result = result;
  if (search) baseQuery.$text = { $search: search };
  if (startDate || endDate) {
    baseQuery.createdAt = {};
    if (startDate) baseQuery.createdAt.$gte = new Date(startDate);
    if (endDate)   baseQuery.createdAt.$lte = new Date(endDate);
  }

  const actualLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), MAX_PAGE_SIZE);

  let indexHint;
  if (search)            indexHint = 'details_text';
  else if (action)       indexHint = { schoolId: 1, action: 1, createdAt: -1 };
  else if (performedBy) indexHint = { schoolId: 1, performedBy: 1, createdAt: -1 };
  else if (targetType)  indexHint = { schoolId: 1, targetType: 1, createdAt: -1 };
  else              indexHint = { schoolId: 1, createdAt: -1 };

  const [logs, total] = await Promise.all([
    AuditLog.find(baseQuery)
      .hint(indexHint)
      .sort(search ? { score: { $meta: 'textScore' } } : { createdAt: -1 })
      .skip(skip)
      .limit(actualLimit)
      .lean(),
    AuditLog.countDocuments(baseQuery),
  ]);

  const nextCursor =
    skip + logs.length < total && logs.length > 0
      ? Buffer.from(JSON.stringify({
          createdAt: logs[logs.length - 1].createdAt,
          _id: logs[logs.length - 1]._id,
        })).toString('base64')
      : null;

  return { logs, total, page: actualPage, limit: actualLimit, pages: Math.ceil(total / actualLimit) || 1, nextCursor };
}

async function getRecentAuditLogs(schoolId, limit = 10) {
  return AuditLog.find({ schoolId }).sort({ createdAt: -1 }).limit(limit).lean();
}

/**
 * verifyAuditChain — walks the chain for a school and reports broken links.
 *
 * Returns { ok: boolean, scanned: number, broken: Array<{ _id, reason }> }
 *
 * Broken entries are those where:
 *   (a) recomputed entryHash !== stored entryHash, or
 *   (b) stored prevHash !== entryHash of the prior record.
 */
async function verifyAuditChain(schoolId, { limit = 1000 } = {}) {
  const entries = await AuditLog.find({ schoolId })
    .sort({ seq: 1 })
    .limit(limit)
    .lean()
    .bypassTenantScope();

  const broken = [];
  let prevHash = null;

  for (const entry of entries) {
    // (a) Recompute hash to detect field-level tampering
    const recomputed = _computeEntryHash({
      schoolId:     entry.schoolId,
      action:       entry.action,
      performedBy:  entry.performedBy,
      targetId:     entry.targetId,
      targetType:   entry.targetType,
      details:      entry.details,
      result:       entry.result,
      errorMessage: entry.errorMessage,
      ipAddress:    entry.ipAddress,
      prevHash:     entry.prevHash,
      createdAt:    entry.createdAt,
    });

    if (recomputed !== entry.entryHash) {
      broken.push({ _id: entry._id, reason: 'entryHash_mismatch' });
    } else if (entry.prevHash !== prevHash) {
      // (b) Chain link broken: this entry doesn't point to the previous one
      broken.push({ _id: entry._id, reason: 'chain_link_broken' });
    }

    prevHash = entry.entryHash;
  }

  return { ok: broken.length === 0, scanned: entries.length, broken };
}

/** Maximum number of rows that may be exported in a single request. */
const MAX_EXPORT_ROWS = 10000;

/**
 * exportAuditLogs — fetch up to MAX_EXPORT_ROWS matching records and return
 * them as a flat array suitable for CSV or JSON serialisation.
 *
 * Accepts the same filter parameters as getAuditLogs (minus pagination).
 * Sorted oldest-first so the export is chronologically readable.
 *
 * @param {object} filters - { schoolId, action, targetType, performedBy,
 *                             result, startDate, endDate, limit? }
 * @returns {Promise<Array>}  array of plain audit log objects
 */
async function exportAuditLogs(filters = {}) {
  const {
    schoolId, action, targetType, performedBy, result,
    startDate, endDate,
    limit: requestedLimit,
  } = filters;

  const query = { schoolId };
  if (action)      query.action      = action;
  if (targetType)  query.targetType  = targetType;
  if (performedBy) query.performedBy = performedBy;
  if (result)      query.result      = result;
  if (startDate || endDate) {
    query.createdAt = {};
    if (startDate) query.createdAt.$gte = new Date(startDate);
    if (endDate)   query.createdAt.$lte = new Date(endDate);
  }

  const limit = Math.min(
    Math.max(parseInt(requestedLimit, 10) || MAX_EXPORT_ROWS, 1),
    MAX_EXPORT_ROWS
  );

  return AuditLog.find(query)
    .sort({ createdAt: 1 })
    .limit(limit)
    .lean()
    .bypassTenantScope();
}

/** How many entries one archive update touches at a time. */
const ARCHIVE_BATCH_SIZE = parseInt(process.env.AUDIT_ARCHIVE_BATCH_SIZE, 10) || 1000;

/** SystemConfig key holding the archived-segment boundary for a school. */
function _archiveBoundaryKey(schoolId) {
  return `audit:archive_boundary:${schoolId}`;
}

/**
 * archiveAuditLogs — apply the retention policy (#885, #1609, #2181).
 *
 * Entries older than `retentionDays` are flagged `archived: true` so they can
 * be offloaded to cold storage. Nothing is ever deleted or rewritten: the
 * `archived` flag is not part of the hashed fields, so verifyAuditChain keeps
 * passing over archived and live entries alike.
 *
 * Archiving happens per school and always covers a whole chain segment: every
 * entry with seq <= the highest seq older than the cut-off. That keeps the
 * archived part of each chain contiguous, so a cold-storage export can be
 * verified on its own. The last archived entry (seq + entryHash) is recorded
 * in SystemConfig as the boundary where the live chain continues.
 *
 * A failure for one school is logged and does not stop the others.
 *
 * @param {number} retentionDays
 * @returns {Promise<{ cutoff: Date, archived: number, schools: number, failed: number }>}
 */
async function archiveAuditLogs(retentionDays) {
  const days = Number(retentionDays);
  if (!Number.isFinite(days) || days <= 0) {
    throw new TypeError('archiveAuditLogs: retentionDays must be a positive number');
  }
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  // Cross-school maintenance job: intentionally spans every tenant.
  const schoolIds = await AuditLog.distinct('schoolId', {
    archived: { $ne: true },
    createdAt: { $lt: cutoff },
  }).bypassTenantScope();

  let archived = 0;
  let schools = 0;
  let failed = 0;

  for (const schoolId of schoolIds) {
    try {
      const boundary = await AuditLog.findOne({ schoolId, createdAt: { $lt: cutoff } })
        .sort({ seq: -1 })
        .select('seq entryHash')
        .lean();
      if (!boundary) continue;

      let schoolArchived = 0;
      for (;;) {
        const batch = await AuditLog.find({
          schoolId,
          archived: { $ne: true },
          seq: { $lte: boundary.seq },
        })
          .sort({ seq: 1 })
          .limit(ARCHIVE_BATCH_SIZE)
          .select('_id')
          .lean();
        if (batch.length === 0) break;

        const res = await AuditLog.updateMany(
          { schoolId, _id: { $in: batch.map((d) => d._id) } },
          { $set: { archived: true } },
        );
        schoolArchived += (res && (res.modifiedCount ?? res.nModified)) || 0;
        if (batch.length < ARCHIVE_BATCH_SIZE) break;
      }

      const key = _archiveBoundaryKey(schoolId);
      await SystemConfig.updateOne(
        { key },
        {
          $set: {
            key,
            value: {
              seq: boundary.seq,
              entryHash: boundary.entryHash,
              cutoff: cutoff.toISOString(),
              archivedAt: new Date().toISOString(),
            },
          },
        },
        { upsert: true },
      );

      archived += schoolArchived;
      schools += 1;
    } catch (err) {
      failed += 1;
      logger.error('[AuditService] Failed to archive audit logs for school', {
        schoolId,
        error: err.message,
      });
    }
  }

  if (archived > 0 || failed > 0) {
    logger.info('[AuditService] Audit log archive run complete', {
      cutoff: cutoff.toISOString(),
      archived,
      schools,
      failed,
    });
  }

  return { cutoff, archived, schools, failed };
}

module.exports = {
  logAudit,
  getAuditLogs,
  getRecentAuditLogs,
  verifyAuditChain,
  exportAuditLogs,
  archiveAuditLogs,
  getAuditHealth,
  _resetAuditFailureCount,
  _computeEntryHash,
};
