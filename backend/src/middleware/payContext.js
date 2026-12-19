'use strict';

/**
 * requirePayContext: abuse guard for anonymous payment flows (#2170).
 *
 * POST /api/anchor/initiate and GET /api/anchor/status/:anchorTxId make the
 * server do outbound work on the caller's behalf: fetch the anchor's
 * stellar.toml, run a SEP-10 handshake signed with ANCHOR_PLATFORM_KEYPAIR,
 * create a real deposit at the anchor and start a polling loop. Without a
 * guard any anonymous caller could use that for amplification and to exhaust
 * the process and the anchor.
 *
 * The caller must present exactly one pay context:
 *
 *  - a signed pay-link token (#1937), in the `X-Pay-Link-Token` header or the
 *    `payLinkToken` body field, checked with payLinkService.resolvePayLink;
 *  - a parent-portal credential (#1637): the parent session cookie, the
 *    `X-Parent-Token` header or `Authorization: Parent <token>`, checked the
 *    same way as requireParentAuth.
 *
 * On success it sets:
 *   req.payContext = { schoolId, studentId, source }
 * Controllers must use req.payContext.studentId, never req.body.studentId.
 *
 * Responses:
 *   401 PAY_CONTEXT_REQUIRED          no pay context presented
 *   401 PAY_CONTEXT_INVALID           context presented but invalid/expired/revoked
 *   400 PAY_CONTEXT_AMBIGUOUS         more than one kind of context presented
 *   403 PAY_CONTEXT_SCHOOL_MISMATCH   context is for a different school
 *   403 PAY_CONTEXT_STUDENT_MISMATCH  requested student is not bound to the context
 *
 * Every rejection happens before any outbound call.
 */

const { resolvePayLink } = require('../services/payLinkService');
const {
  verifyParentToken,
  verifyParentSession,
  PARENT_SESSION_COOKIE,
} = require('../services/parentPortalService');
const logger = require('../utils/logger').child('PayContext');

function header(req, name) {
  if (typeof req.get === 'function') return req.get(name);
  return req.headers ? req.headers[name.toLowerCase()] : undefined;
}

function extractPayLinkToken(req) {
  const fromHeader = header(req, 'X-Pay-Link-Token');
  if (typeof fromHeader === 'string' && fromHeader.trim()) return fromHeader.trim();
  const fromBody = req.body && req.body.payLinkToken;
  if (typeof fromBody === 'string' && fromBody.trim()) return fromBody.trim();
  return null;
}

// Same sources as requireParentAuth (never the query string).
function extractParentCredential(req) {
  const cookies = req.cookies || {};
  const session = cookies[PARENT_SESSION_COOKIE];
  if (typeof session === 'string' && session) return { session };

  const tokenHeader = header(req, 'X-Parent-Token');
  if (typeof tokenHeader === 'string' && tokenHeader.trim()) return { token: tokenHeader.trim() };

  const auth = header(req, 'Authorization') || '';
  const match = /^Parent\s+(.+)$/i.exec(auth);
  return match ? { token: match[1].trim() } : null;
}

function requestedStudentId(req) {
  const fromBody = req.body && req.body.studentId;
  if (fromBody !== undefined && fromBody !== null && fromBody !== '') return String(fromBody);
  const fromQuery = req.query && req.query.studentId;
  if (typeof fromQuery === 'string' && fromQuery) return fromQuery;
  return null;
}

function reject(res, status, code, error, extra = {}) {
  return res.status(status).json({ error, code, ...extra });
}

async function requirePayContext(req, res, next) {
  const payLinkToken = extractPayLinkToken(req);
  const parentCredential = extractParentCredential(req);

  if (!payLinkToken && !parentCredential) {
    return reject(res, 401, 'PAY_CONTEXT_REQUIRED',
      'A pay link or parent portal session is required to start a payment.');
  }
  if (payLinkToken && parentCredential) {
    return reject(res, 400, 'PAY_CONTEXT_AMBIGUOUS',
      'Provide either a pay link or a parent portal session, not both.');
  }

  const requested = requestedStudentId(req);
  let context;

  try {
    if (payLinkToken) {
      const { school, student } = await resolvePayLink(payLinkToken);
      if (requested && requested !== String(student.studentId)) {
        return reject(res, 403, 'PAY_CONTEXT_STUDENT_MISMATCH',
          'This pay link is not valid for the requested student.');
      }
      context = { schoolId: school.schoolId, studentId: String(student.studentId), source: 'pay_link' };
    } else {
      const record = parentCredential.session
        ? await verifyParentSession(parentCredential.session)
        : await verifyParentToken(parentCredential.token);
      const studentIds = (record.studentIds || []).map(String);

      let studentId;
      if (requested) {
        if (!studentIds.includes(requested)) {
          return reject(res, 403, 'PAY_CONTEXT_STUDENT_MISMATCH',
            'This parent session is not linked to the requested student.');
        }
        studentId = requested;
      } else if (studentIds.length === 1) {
        studentId = studentIds[0];
      } else {
        // Several linked students and none chosen: nothing safe to default to.
        return reject(res, 403, 'PAY_CONTEXT_STUDENT_MISMATCH',
          'Choose which linked student this payment is for.');
      }
      context = { schoolId: record.schoolId, studentId, source: 'parent_portal' };
    }
  } catch (err) {
    if (err && err.status === 401) {
      return reject(res, 401, 'PAY_CONTEXT_INVALID',
        'The pay link or parent portal session is invalid or has expired.',
        err.code ? { reason: err.code } : {});
    }
    logger.error('Failed to resolve pay context', { error: err && err.message });
    return next(err);
  }

  // resolveSchool runs first and derives req.schoolId from the request. The
  // pay context must belong to that same school.
  if (req.schoolId && String(context.schoolId) !== String(req.schoolId)) {
    return reject(res, 403, 'PAY_CONTEXT_SCHOOL_MISMATCH',
      'This pay link or parent session belongs to a different school.');
  }

  req.payContext = context;
  return next();
}

module.exports = { requirePayContext };
