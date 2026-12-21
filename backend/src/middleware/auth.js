'use strict';

const logger = require('../utils/logger').child('AuthMiddleware');
const { logAudit } = require('../services/auditService');
const { get, set } = require('../cache');
const { sendAdminAlert } = require('../services/alertService');
const { getRedisClient, isRedisReady } = require('../config/redisClient');
const { hashIp, stripQueryString } = require('../utils/piiRedaction');
const User = require('../models/userModel');
const School = require('../models/schoolModel');
const tokenService = require('../services/tokenService');
const {
  findActiveBlock,
  recordAuthFailure,
  BLOCK_TTL,
} = require('../services/authIpBlockService');

// Missing-credential requests are not counted towards a block, but they still
// reach the server, so they are audited at most once per IP per window.
const MISSING_TOKEN_AUDIT_WINDOW = 60; // seconds
const SESSION_USER_CACHE_TTL = 30; // seconds; bounds deactivation staleness
const CLAIMED_SCHOOL_CACHE_TTL = 60;
const AUTH_FAILURE_AUDIT_WINDOW = 60;

// Keyed by hashIp so the in-process audit sampler never holds a raw address.
function missingTokenAuditKey(ip) {
  return `auth_missing_audit:${hashIp(ip)}`;
}

function authFailureAuditKey(ip, code) {
  return `auth_failure_audit:${hashIp(ip)}:${code}`;
}

function sessionUserCacheKey(userId) {
  return `auth_session_user:${userId}`;
}

// X-School-ID is attacker-controlled at this point (no token has been verified),
// so it is only recorded as a claim when it names a school that actually exists.
async function resolveClaimedSchoolId(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue) return undefined;
  const cacheKey = `auth_claimed_school:${headerValue}`;
  const cached = get(cacheKey);
  if (cached !== undefined) return cached || undefined;
  try {
    const school = await School.exists({ schoolId: headerValue });
    set(cacheKey, school ? headerValue : null, CLAIMED_SCHOOL_CACHE_TTL);
    return school ? headerValue : undefined;
  } catch (err) {
    logger.warn('[AuthMiddleware] Failed to verify claimed school', { error: err.message });
    return undefined;
  }
}

// Cookie first, then Bearer header. Both middlewares use the same precedence.
function presentedToken(req) {
  const authHeader = req.headers?.['authorization'];
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const cookieToken = req.cookies?.admin_token || null;
  return cookieToken || bearerToken;
}

function sendIpBlocked(res) {
  if (typeof res.set === 'function') res.set('Retry-After', String(BLOCK_TTL));
  return res.status(429).json({ error: 'Too many requests, IP temporarily blocked.', code: 'IP_BLOCKED' });
}

// ── Session revocation check ──────────────────────────────────────────────────
// Deactivation and role changes bump user.tokenVersion and revoke refresh
// families. Access tokens carry the tokenVersion they were minted with, so a
// mismatch (or an inactive user) means the session must be rejected now rather
// than at access-token expiry.
//
// Returns null when the token is still valid, or a { status, body } object to
// send back when it has been revoked.
async function checkSessionRevoked(decoded) {
  // Env super-admin tokens (role:'admin') are not backed by a DB user row.
  // #1939 — the env super-admin's userId is the literal 'super_admin', which is not
  // an ObjectId; looking it up would throw a CastError and fail every request.
  if (decoded.userId === 'super_admin') return null;

  const userId = decoded.userId || decoded.sub || decoded.id;
  if (!userId) {
    return { status: 401, body: { error: 'Session identity is missing.', code: 'SESSION_INVALID' } };
  }

  const cacheKey = sessionUserCacheKey(userId);
  let user = get(cacheKey);
  if (user === undefined) {
    try {
      user = await User.findById(userId).select('isActive tokenVersion').lean();
      // Cache both positive and missing results so deleted users cannot force a
      // database read on every request. The short TTL bounds revocation lag.
      set(cacheKey, user || null, SESSION_USER_CACHE_TTL);
    } catch (err) {
      logger.error('[AuthMiddleware] Failed to load user for session check', { error: err.message, userId });
      return { status: 500, body: { error: 'Server error validating session.', code: 'SESSION_CHECK_FAILED' } };
    }
  }

  if (!user) {
    return { status: 401, body: { error: 'Session is no longer valid.', code: 'SESSION_REVOKED' } };
  }

  if (user.isActive === false) {
    return { status: 401, body: { error: 'Account is deactivated.', code: 'SESSION_REVOKED' } };
  }

  // Tokens must carry the tokenVersion they were minted with (see
  // buildAccessPayload in authController). A missing claim is treated as 0 so
  // legacy tokens minted before the claim existed are not falsely rejected
  // while the stored version is still 0.
  const storedVersion = user.tokenVersion || 0;
  const tokenVersion = decoded.tokenVersion || 0;
  if (storedVersion !== tokenVersion) {
    return { status: 401, body: { error: 'Session has been revoked.', code: 'SESSION_REVOKED' } };
  }

  return null;
}

// ── Shared failure handler (used by both middleware factories) ────────────────

async function handleAuthFailure(req, res, ip, reason, code, { countTowardsBlock = true } = {}) {
  const ipHash = hashIp(ip);
  const endpoint = stripQueryString(req.originalUrl);
  logger.warn(`Failed auth attempt: ${reason}`, { ipHash, endpoint, code });

  // Every failure is audited under the system tenant, never under a tenant the
  // caller names. Missing-credential probes are sampled to one row per IP per window.
  // Auth failures from attacker-controlled tokens are sampled per (IP, code)
  // so invalid-token floods cannot turn the audit chain into a write-amplifier.
  const sampledCode = ['MISSING_AUTH_TOKEN', 'INVALID_AUTH_TOKEN', 'TOKEN_EXPIRED', 'SESSION_REVOKED', 'TENANT_MISMATCH'].includes(code);
  let shouldAudit = true;
  if (sampledCode) {
    const key = code === 'MISSING_AUTH_TOKEN' ? missingTokenAuditKey(ip) : authFailureAuditKey(ip, code);
    shouldAudit = !get(key);
    if (shouldAudit) set(key, true, code === 'MISSING_AUTH_TOKEN' ? MISSING_TOKEN_AUDIT_WINDOW : AUTH_FAILURE_AUDIT_WINDOW);
  }

  if (shouldAudit) {
    const claimedSchoolId = await resolveClaimedSchoolId(req.headers?.['x-school-id']);

    await logAudit({
      schoolId: 'system',
      action: 'auth_failure',
      performedBy: 'anonymous',
      targetType: 'auth',
      details: {
        ipHash,
        endpoint,
        code,
        reason,
        ...(claimedSchoolId ? { claimedSchoolId } : {}),
      },
      result: 'failure',
      errorMessage: reason,
      // Stored hashed, consistent with the logging policy in docs/privacy.md.
      ipAddress: ipHash,
      userAgent: req.headers?.['user-agent'],
    });
  }

  if (countTowardsBlock) {
    // Blocks are scoped to (IP, presented token). A shared NAT address is only
    // blocked for the credential that keeps failing; the IP-wide backstop is high.
    await recordAuthFailure({ ip, token: presentedToken(req) }).catch((err) => {
      logger.error('[AuthMiddleware] Failed to record auth failure', { error: err.message, ipHash });
    });
  }

  return res.status(401).json({ error: reason, code });
}

// ── MFA enrolment gate (#1942) ───────────────────────────────────────────────
// handleLogin issues a restricted token (mfaSetupPending) when MFA is required
// (REQUIRE_MFA or school.requireMfa) and the user has not enrolled a personal
// TOTP secret. Such a token may reach only the enrolment and session endpoints
// below. Every other route refuses it, so a password alone cannot reach data.
const MFA_ENROLMENT_ALLOWED_PATHS = new Set([
  '/api/auth/mfa/user/setup',
  '/api/auth/mfa/user/verify',
  '/api/auth/me',
  '/api/auth/logout',
]);

function isMfaEnrolmentBlocked(req, decoded) {
  if (decoded.mfaSetupPending !== true) return false;
  // Express routes are case-insensitive and ignore a trailing slash, so
  // normalise the same way before comparing against the allow-list.
  const path = String(req.originalUrl || req.url || '')
    .split('?')[0]
    .replace(/\/+$/, '')
    .toLowerCase();
  return !MFA_ENROLMENT_ALLOWED_PATHS.has(path);
}

const MFA_ENROLLMENT_RESPONSE = {
  error: 'Multi-factor authentication must be set up before you can access this resource.',
  code: 'MFA_ENROLLMENT_REQUIRED',
};

function isSuperAdminPrincipal(decoded) {
  return decoded.role === 'admin' ||
    (Array.isArray(decoded.roles) && decoded.roles.includes('super_admin'));
}

// ── requireAdminAuth ──────────────────────────────────────────────────────────
// Protects global super-admin endpoints. Accepts JWTs with role:'admin' (env
// super-admin) or roles including 'super_admin' (DB super-admin).

async function requireAdminAuth(req, res, next) {
  const ip = req.ip || req.connection?.remoteAddress || 'unknown';
  const token = presentedToken(req);

  if (await findActiveBlock({ ip, token })) {
    return sendIpBlocked(res);
  }

  if (!token) {
    // A missing credential is "not logged in yet", not a brute-force attempt —
    // there is nothing to guess. Counting it would let normal logged-out page
    // loads (e.g. an /auth/me probe) self-trigger the IP block. Forged/invalid
    // tokens and bad login credentials still count below.
    return handleAuthFailure(req, res, ip,
      'Authentication required. Provide an admin session cookie or Bearer token.',
      'MISSING_AUTH_TOKEN',
      { countTowardsBlock: false }
    );
  }

  try {
    const decoded = tokenService.verify(token);

    if (decoded.sid && await tokenService.isSessionRevoked(decoded.sid)) {
      return handleAuthFailure(req, res, ip, 'Session has been revoked.', 'SESSION_REVOKED', { countTowardsBlock: false });
    }

    if (isMfaEnrolmentBlocked(req, decoded)) {
      return res.status(403).json(MFA_ENROLLMENT_RESPONSE);
    }

    // Accept the old role:'admin' shape AND the new roles:['super_admin'] shape
    const isSuperAdmin = isSuperAdminPrincipal(decoded);

    if (!isSuperAdmin) {
      return res.status(403).json({ error: 'Forbidden. Admin role required.', code: 'INSUFFICIENT_ROLE' });
    }

    // Reject tokens whose session has been revoked (deactivated/demoted user).
    const revoked = await checkSessionRevoked(decoded);
    if (revoked) {
      return res.status(revoked.status).json(revoked.body);
    }

    req.admin = decoded;
    req.user = decoded; // alias so downstream code works regardless of which middleware ran
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return handleAuthFailure(req, res, ip, 'Token has expired.', 'TOKEN_EXPIRED', { countTowardsBlock: false });
    }
    return handleAuthFailure(req, res, ip, 'Invalid token.', 'INVALID_AUTH_TOKEN');
  }
}

// ── requireSchoolAuth ─────────────────────────────────────────────────────────
// Tenant-scoped middleware for school-operator endpoints.
//
// Usage: router.get('/students', requireSchoolAuth(['owner', 'staff']), handler)
//
// Rules:
//  • JWT must be valid and signed with the pinned algorithm/issuer/audience.
//  • Token schoolId must match X-School-ID request header (tenant isolation).
//  • If allowedRoles is non-empty, the token's roles array must contain at least
//    one of them.
//  • The env super-admin (role:'admin') is always granted access so that the
//    break-glass account can reach every tenant without needing a scoped token.

function requireSchoolAuth(allowedRoles = []) {
  return async function schoolAuthMiddleware(req, res, next) {
    const ip = req.ip || req.connection?.remoteAddress || 'unknown';
    const token = presentedToken(req);

    if (await findActiveBlock({ ip, token })) {
      return sendIpBlocked(res);
    }

    if (!token) {
      // See requireAdminAuth: a missing credential is not a brute-force attempt.
      return handleAuthFailure(req, res, ip,
        'Authentication required.',
        'MISSING_AUTH_TOKEN',
        { countTowardsBlock: false }
      );
    }

    let decoded;
    try {
      decoded = tokenService.verify(token);
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return handleAuthFailure(req, res, ip, 'Token has expired.', 'TOKEN_EXPIRED', { countTowardsBlock: false });
      }
      return handleAuthFailure(req, res, ip, 'Invalid token.', 'INVALID_AUTH_TOKEN');
    }

    if (decoded.sid && await tokenService.isSessionRevoked(decoded.sid)) {
      return handleAuthFailure(req, res, ip, 'Session has been revoked.', 'SESSION_REVOKED', { countTowardsBlock: false });
    }

    // Reject tokens whose session has been revoked (deactivated/demoted user).
    const revoked = await checkSessionRevoked(decoded);
    if (revoked) {
      return res.status(revoked.status).json(revoked.body);
    }

    if (isMfaEnrolmentBlocked(req, decoded)) {
      return res.status(403).json(MFA_ENROLLMENT_RESPONSE);
    }

    const isSuperAdmin = isSuperAdminPrincipal(decoded);
    // Accept schoolId from X-School-ID header, URL param, or route param.
    // URL param support enables EventSource (which cannot send custom headers).
    const requestedSchoolId =
      req.headers['x-school-id'] || req.query?.schoolId || req.params?.schoolId;

    if (!isSuperAdmin) {
      if (!decoded.schoolId) {
        return res.status(403).json({
          error: 'Forbidden. Token is not scoped to a school.',
          code: 'MISSING_TENANT_CLAIM',
        });
      }

      if (requestedSchoolId && String(decoded.schoolId) !== String(requestedSchoolId)) {
        return res.status(403).json({
          error: 'Forbidden. Token schoolId does not match the requested school.',
          code: 'TENANT_MISMATCH',
        });
      }

      if (Array.isArray(allowedRoles) && allowedRoles.length > 0) {
        const tokenRoles = Array.isArray(decoded.roles) ? decoded.roles : [];
        const hasRole = tokenRoles.some((role) => allowedRoles.includes(role));
        if (!hasRole) {
          return res.status(403).json({
            error: `Forbidden. Required role: ${allowedRoles.join(' or ')}.`,
            code: 'INSUFFICIENT_ROLE',
          });
        }
      }

      req.schoolId = decoded.schoolId;
    } else {
      // Super-admins may override any tenant, but preserve the selected school
      // on req for downstream handlers instead of leaving it undefined.
      if (requestedSchoolId) {
        req.schoolId = requestedSchoolId;
      } else if (decoded.schoolId) {
        req.schoolId = decoded.schoolId;
      }
    }

    // req.admin is set for EVERY authenticated user (it is an alias of req.user,
    // kept for backwards compatibility). Do NOT use its presence to decide what a
    // caller may see — branch on the role instead (req.user.roles /
    // req.admin.role), e.g. studentController.getAllStudents picks its PII
    // projection from the role, not from `req.admin ? ... : ...`.
    req.user = decoded;
    req.admin = decoded;
    next();
  };
}

// ── optionalAdminAuth (#2176) ─────────────────────────────────────────────────
// Populates req.admin/req.user only when a valid super-admin token is present.
// Anonymous callers, invalid/expired tokens, non-admin tokens and revoked or
// MFA-enrolment-blocked sessions all continue unauthenticated: this guards a
// public route, so it never 401s, audits a failure, or counts towards an IP
// block. Downstream (schoolController) branches on the role, not mere presence.
async function optionalAdminAuth(req, res, next) {
  try {
    const token = presentedToken(req);
    if (!token) return next();

    let decoded;
    try {
      decoded = tokenService.verify(token);
    } catch (_) {
      return next();
    }

    if (decoded.sid && await tokenService.isSessionRevoked(decoded.sid).catch(() => true)) {
      return next();
    }

    if (isMfaEnrolmentBlocked(req, decoded)) return next();

    const isSuperAdmin =
      decoded.role === 'admin' ||
      (Array.isArray(decoded.roles) && decoded.roles.includes('super_admin'));
    if (!isSuperAdmin) return next();

    const revoked = await checkSessionRevoked(decoded);
    if (revoked) return next();

    req.admin = decoded;
    req.user = decoded;
    return next();
  } catch (_) {
    return next();
  }
}

module.exports = {
  requireAdminAuth,
  requireSchoolAuth,
  optionalAdminAuth,
};
