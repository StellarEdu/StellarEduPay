'use strict';

/**
 * Step-up re-authentication (#2171, #2172).
 *
 * Some actions are exactly what an attacker with a stolen session would do
 * first: pointing payment webhooks at their own server, rotating a webhook
 * secret, moving a school's settlement wallet, approving a refund. A valid
 * session alone is not enough for these. The caller must have re-confirmed
 * their password (and TOTP code, when enrolled) within the last few minutes.
 *
 * This module is the single implementation of that check. It used to live as
 * a fragment in schoolController that lazily required two modules that never
 * existed (services/lockoutService, services/mfaService). The lockout now
 * reuses authIpBlockService and TOTP reuses mfaController's replay-protected
 * verifier.
 *
 * A caller proves a recent step-up in one of two ways:
 *
 *  1. `X-Step-Up: <token>`: a short-lived token from POST /api/auth/step-up.
 *     It is bound to the user and to the session (sid) it was issued for, and
 *     carries the time of the step-up (`stepUpAt`).
 *  2. Inline credentials in the body (`confirmPassword`, plus `mfaCode` when
 *     MFA is enabled). This keeps existing clients working.
 *
 * Anything else gets 401 STEP_UP_REQUIRED. When the lockout store cannot be
 * read or written, the check fails closed with 503 STEP_UP_UNAVAILABLE rather
 * than allowing unthrottled password guessing.
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const User = require('../models/userModel');
const tokenService = require('../services/tokenService');
const { findActiveBlock, recordAuthFailure } = require('../services/authIpBlockService');
const { isAdminTotpConfigured, verifyAdminTotp } = require('../services/adminTotpService');
const { verifyUserTotp } = require('../controllers/mfaController');
const { logAudit } = require('../services/auditService');
const logger = require('../utils/logger').child('StepUp');

const STEP_UP_HEADER = 'x-step-up';
const STEP_UP_AUDIENCE = 'stellaredupay-step-up';
const STEP_UP_TYP = 'step_up';
const DEFAULT_MAX_AGE_SECONDS = 300;
const ENV_ADMIN_ID = 'super_admin';

// ── Helpers ───────────────────────────────────────────────────────────────────

// Constant-time string comparison that does not leak length (#1773).
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  const len = Math.max(bufA.length, bufB.length, 1);
  const padA = Buffer.alloc(len);
  const padB = Buffer.alloc(len);
  bufA.copy(padA);
  bufB.copy(padB);
  return crypto.timingSafeEqual(padA, padB) && bufA.length === bufB.length;
}

// Step-up tokens get their own key so they can never be replayed as access
// tokens, and access tokens can never be presented as step-up proof.
function getStepUpKey() {
  const base = process.env.JWT_SIGNING_KEY || process.env.JWT_SECRET;
  if (!base) throw new Error('JWT_SECRET is not configured');
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(base), Buffer.alloc(0), Buffer.from('step-up-token'), 32)
  ).toString('hex');
}

/** True when the authenticated principal is the env super-admin (no DB row). */
function isEnvAdmin(user) {
  if (!user) return false;
  if (user.userId === ENV_ADMIN_ID) return true;
  return user.role === 'admin' && !user.userId && !user.sub;
}

/** Stable identity for the authenticated principal, or null. */
function principalId(user) {
  if (!user) return null;
  if (isEnvAdmin(user)) return ENV_ADMIN_ID;
  const id = user.userId || user.sub || user.id;
  return id ? String(id) : null;
}

function clientIp(req) {
  return req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';
}

// The lockout is keyed per (IP, principal). authIpBlockService fingerprints
// the token value, so a stable per-principal string gives a per-user counter
// that is separate from the access-token counters.
function lockoutCredential(id) {
  return `step-up:${id}`;
}

function stepUpRequired(message) {
  return {
    status: 401,
    body: {
      error: message || 'Please confirm your password to continue.',
      code: 'STEP_UP_REQUIRED',
    },
  };
}

function stepUpUnavailable() {
  return {
    status: 503,
    body: {
      error: 'Identity confirmation is temporarily unavailable. Please try again shortly.',
      code: 'STEP_UP_UNAVAILABLE',
    },
  };
}

// ── Credential verification ───────────────────────────────────────────────────

/**
 * Verify a password (and TOTP code when MFA is enabled) for the authenticated
 * principal.
 *
 * @param {import('express').Request} req  must have req.user set by auth middleware
 * @param {{ password?: string, mfaCode?: string }} credentials
 * @returns {Promise<{ ok: true } | { ok: false, reason: string, status: number }>}
 *   status is 401 for a failed confirmation and 503 when the lockout store is
 *   unavailable (fail closed).
 */
async function verifyStepUp(req, { password, mfaCode } = {}) {
  const auditContext = req.auditContext || {};
  const user = req.user || null;
  const id = principalId(user);
  const schoolId = (req.params && req.params.schoolId) || req.schoolId || undefined;
  const performedBy = auditContext.performedBy || (user && (user.email || id)) || 'unknown';

  const audit = async (result, details) => {
    try {
      await logAudit({
        schoolId,
        action: 'step_up_verification',
        performedBy,
        targetId: schoolId,
        targetType: 'school',
        details,
        result,
        ipAddress: auditContext.ipAddress,
        userAgent: auditContext.userAgent,
      });
    } catch {
      // Auditing must never mask the step-up outcome.
    }
  };

  const fail = async (reason, status = 401) => {
    await audit('failure', { reason });
    return { ok: false, reason, status };
  };

  if (!id) return fail('unauthenticated');

  const ip = clientIp(req);
  const credential = lockoutCredential(id);

  // Counting a failure is part of the control. If it cannot be recorded the
  // lockout does not work, so refuse rather than continue.
  const countFailure = async (reason) => {
    try {
      await recordAuthFailure({ ip, token: credential });
    } catch (err) {
      logger.error('Could not record step-up failure; failing closed', { error: err.message });
      return fail('lockout_unavailable', 503);
    }
    return fail(reason);
  };

  // --- Lockout check (fail closed) ----------------------------------------
  try {
    if (await findActiveBlock({ ip, token: credential })) {
      return fail('locked_out');
    }
  } catch (err) {
    logger.error('Step-up lockout store unavailable; failing closed', { error: err.message });
    return fail('lockout_unavailable', 503);
  }

  if (!password || typeof password !== 'string') {
    return fail('missing_password');
  }

  // --- Password -------------------------------------------------------------
  let dbUser = null;
  let passwordOk = false;
  if (id === ENV_ADMIN_ID) {
    const hash = process.env.ADMIN_PASSWORD_HASH;
    if (hash) {
      passwordOk = await bcrypt.compare(password, hash);
    } else if (process.env.ADMIN_PASSWORD) {
      // Legacy fallback: plaintext env var, only when no hash is configured.
      passwordOk = safeEqual(password, process.env.ADMIN_PASSWORD);
    }
  } else {
    // req.user is the decoded access token. It carries no password hash or
    // MFA state, so load the account.
    try {
      dbUser = await User.findById(id).select('+passwordHash +mfaSecret');
    } catch (err) {
      logger.warn('Failed to load user for step-up', { error: err.message });
      dbUser = null;
    }
    if (!dbUser || dbUser.isActive === false || !dbUser.passwordHash) {
      return countFailure('invalid_password');
    }
    passwordOk = await bcrypt.compare(password, dbUser.passwordHash);
  }

  if (!passwordOk) return countFailure('invalid_password');

  // --- Second factor ----------------------------------------------------------
  const mfaEnabled = dbUser ? !!dbUser.mfaEnabled : isAdminTotpConfigured();
  if (mfaEnabled) {
    if (!mfaCode || typeof mfaCode !== 'string') {
      return fail('missing_mfa_code');
    }
    let mfaOk = false;
    try {
      mfaOk = dbUser
        ? await verifyUserTotp(dbUser, mfaCode)
        : (await verifyAdminTotp(mfaCode)).ok;
    } catch (err) {
      logger.warn('TOTP verification error during step-up', { error: err.message });
      mfaOk = false;
    }
    if (!mfaOk) return countFailure('invalid_mfa_code');
  }

  await audit('success', { mfaUsed: mfaEnabled });
  return { ok: true };
}

// ── Step-up tokens ────────────────────────────────────────────────────────────

/**
 * Issue a step-up token for the authenticated principal. Call only after
 * verifyStepUp() succeeded.
 *
 * @returns {{ stepUpToken: string, expiresIn: number }}
 */
function issueStepUpToken(req, { expiresIn = DEFAULT_MAX_AGE_SECONDS } = {}) {
  const user = req.user || {};
  const payload = {
    typ: STEP_UP_TYP,
    sub: principalId(user),
    stepUpAt: Math.floor(Date.now() / 1000),
  };
  if (user.sid) payload.sid = user.sid;
  const stepUpToken = tokenService.signWithKey(payload, getStepUpKey(), {
    expiresIn,
    issuer: tokenService.ISSUER,
    audience: STEP_UP_AUDIENCE,
    jwtid: crypto.randomUUID(),
  });
  return { stepUpToken, expiresIn };
}

/** True when the X-Step-Up token is valid for this principal and session. */
function hasFreshStepUpToken(req, maxAgeSeconds) {
  const raw = req.headers && req.headers[STEP_UP_HEADER];
  if (!raw || typeof raw !== 'string') return false;

  let decoded;
  try {
    decoded = tokenService.verifyWithKey(raw.trim(), getStepUpKey(), {
      issuer: tokenService.ISSUER,
      audience: STEP_UP_AUDIENCE,
    });
  } catch {
    return false;
  }

  if (decoded.typ !== STEP_UP_TYP) return false;
  const user = req.user || {};
  if (!decoded.sub || decoded.sub !== principalId(user)) return false;
  // Bound to the session it was issued in, so a step-up does not carry over
  // to a different (possibly stolen) session of the same user.
  if ((decoded.sid || null) !== (user.sid || null)) return false;
  const age = Math.floor(Date.now() / 1000) - Number(decoded.stepUpAt);
  return Number.isFinite(age) && age >= 0 && age <= maxAgeSeconds;
}

/**
 * Decide whether this request carries a recent step-up.
 *
 * @returns {Promise<null | { status: number, body: object }>} null to proceed,
 *   otherwise the response to send.
 */
async function checkStepUp(req, { maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS } = {}) {
  if (!principalId(req.user)) return stepUpRequired();

  if (hasFreshStepUpToken(req, maxAgeSeconds)) return null;

  const body = req.body || {};
  if (typeof body.confirmPassword === 'string' && body.confirmPassword) {
    const result = await verifyStepUp(req, {
      password: body.confirmPassword,
      mfaCode: body.mfaCode,
    });
    if (result.ok) return null;
    if (result.status === 503) return stepUpUnavailable();
    return stepUpRequired('Identity confirmation failed. Please re-enter your password.');
  }

  return stepUpRequired();
}

/**
 * Express middleware factory: `router.post('/x', requireSchoolAuth(), requireStepUp(), handler)`.
 * Must run after the auth middleware that sets req.user.
 */
function requireStepUp({ maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS } = {}) {
  return async function stepUpMiddleware(req, res, next) {
    try {
      const denied = await checkStepUp(req, { maxAgeSeconds });
      if (denied) return res.status(denied.status).json(denied.body);
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * POST /api/auth/step-up
 * Body: { password, mfaCode? }
 * Returns: { stepUpToken, expiresIn }. Send the token as `X-Step-Up`.
 */
async function handleStepUp(req, res, next) {
  try {
    const { password, mfaCode } = req.body || {};
    const result = await verifyStepUp(req, { password, mfaCode });
    if (!result.ok) {
      if (result.status === 503) {
        const denied = stepUpUnavailable();
        return res.status(denied.status).json(denied.body);
      }
      return res.status(401).json({
        error: 'Identity confirmation failed.',
        code: 'STEP_UP_FAILED',
        reason: result.reason === 'missing_mfa_code' ? 'MFA_CODE_REQUIRED' : undefined,
      });
    }
    return res.json(issueStepUpToken(req));
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  requireStepUp,
  checkStepUp,
  verifyStepUp,
  issueStepUpToken,
  handleStepUp,
  STEP_UP_HEADER,
  DEFAULT_MAX_AGE_SECONDS,
};
