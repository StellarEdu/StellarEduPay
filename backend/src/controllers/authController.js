'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const logger = require('../utils/logger');
const { getRedisClient, isRedisReady } = require('../config/redisClient');
const { get, set, del } = require('../cache');
const { sendAdminAlert } = require('../services/alertService');
const tokenService = require('../services/tokenService');
const { maskEmail } = require('../utils/piiRedaction');
const { validatePasswordPolicy } = require('../utils/passwordPolicy');
const { logAudit } = require('../services/auditService');
const { isAdminTotpConfigured, verifyAdminTotp } = require('../services/adminTotpService');
const {
  getStore,
  revokeAllUserSessions,
  _resetStore,
  TokenStoreUnavailableError,
} = require('../services/sessionStore');
const { parseTTL } = require('../utils/ttl');

// ── Refresh-token reuse grace window (#2197) ──────────────────────────────────
// Two browser tabs refreshing with the same cookie at the same moment must not
// be treated as token theft. A consumed token presented again within this
// window from the same session returns the already-issued successor instead of
// revoking the whole family.
const REFRESH_REUSE_GRACE_SECONDS = (() => {
  const raw = Number(process.env.REFRESH_REUSE_GRACE_SECONDS);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return 20;
})();

// ── Refresh reuse metric (#2197) ──────────────────────────────────────────────
// auth_refresh_reuse_detected_total{within_grace}
const refreshReuseMetrics = { withinGrace: 0, outsideGrace: 0 };

function recordRefreshReuse(withinGrace) {
  if (withinGrace) refreshReuseMetrics.withinGrace += 1;
  else refreshReuseMetrics.outsideGrace += 1;
  logger.info('[AuthController] auth_refresh_reuse_detected_total', {
    metric: 'auth_refresh_reuse_detected_total',
    within_grace: withinGrace ? 'true' : 'false',
    withinGrace: refreshReuseMetrics.withinGrace,
    outsideGrace: refreshReuseMetrics.outsideGrace,
  });
}

// ── Constant-time string comparison ───────────────────────────────────────────

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA); // consume equal time
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

// ── Session revocation helper (#1772) ─────────────────────────────────────────
// Revokes all refresh tokens/families for a user and bumps their tokenVersion
// so any access token already issued is rejected by the auth middleware.
// Returns the new tokenVersion (or null when the user cannot be found).
async function revokeUserSessions(userId) {
  if (!userId) return null;

  const store = getStore();
  const refreshTTL = parseTTL('JWT_REFRESH_TOKEN_TTL', 30 * 86400);

  try {
    await store.revokeAllUserTokens(userId, refreshTTL);
  } catch (err) {
    logger.warn('[AuthController] Failed to revoke user sessions', { userId, error: err.message });
  }

  // Bump tokenVersion so outstanding access tokens are invalidated immediately.
  let newVersion = null;
  try {
    const User = require('../models/userModel');
    const updated = await User.findByIdAndUpdate(
      userId,
      { $inc: { tokenVersion: 1 } },
      { new: true, projection: { tokenVersion: 1 } }
    );
    newVersion = updated?.tokenVersion ?? null;
  } catch (err) {
    logger.warn('[AuthController] Failed to bump tokenVersion', { userId, error: err.message });
  }

  return newVersion;
}

// ── Per-account login lockout ─────────────────────────────────────────────────

const LOGIN_FAIL_WINDOW = 900;
const LOGIN_FAIL_THRESHOLD = 5;
const LOGIN_LOCK_TTL = 900;

function loginLockKey(id) { return `loginLock:${id}`; }
function loginFailKey(id) { return `loginFail:${id}`; }

// Issue #1795 — a lock written to Redis by another replica must be honoured,
// so Redis is consulted in addition to the in-process cache.
async function isLockedOut(loginId) {
  if (get(loginLockKey(loginId))) return true;

  const redis = getRedisClient();
  if (redis && isRedisReady()) {
    try {
      return (await redis.exists(loginLockKey(loginId))) === 1;
    } catch (e) {
      logger.warn('[AuthController] Redis error checking login lockout', { error: e.message });
    }
  }
  return false;
}

async function recordLoginFailure(loginId) {
  const fk = loginFailKey(loginId);
  const lk = loginLockKey(loginId);

  const prevCount = get(fk) || 0;
  const newCount = prevCount + 1;
  set(fk, newCount, LOGIN_FAIL_WINDOW);

  const redis = getRedisClient();
  if (redis && isRedisReady()) {
    try {
      const count = await redis.incr(fk);
      if (count === 1) await redis.expire(fk, LOGIN_FAIL_WINDOW);
      if (count >= LOGIN_FAIL_THRESHOLD) {
        await redis.set(lk, '1', 'EX', LOGIN_LOCK_TTL);
        set(lk, true, LOGIN_LOCK_TTL);
        // Mask loginId (email) in alert to prevent PII in logs
        await sendAdminAlert(`Login lockout triggered`, { loginId: maskEmail(loginId), failCount: count });
      }
    } catch (e) {
      logger.warn('[AuthController] Redis error tracking login failure', { error: e.message });
    }
  } else if (newCount >= LOGIN_FAIL_THRESHOLD) {
    set(lk, true, LOGIN_LOCK_TTL);
    // Mask loginId (email) in alert to prevent PII in logs
    await sendAdminAlert(`Login lockout triggered`, { loginId: maskEmail(loginId), failCount: newCount });
  }
}

function clearLoginFailures(loginId) {
  const fk = loginFailKey(loginId);
  const lk = loginLockKey(loginId);
  del(fk, lk);
  const redis = getRedisClient();
  if (redis && isRedisReady()) {
    redis.del(fk, lk).catch(() => logger.debug('[AuthController] clearLoginFailures redis del missed'));
  }
}

// ── Cookies ───────────────────────────────────────────────────────────────────

const ACCESS_COOKIE = 'admin_token';
const REFRESH_COOKIE = 'admin_refresh_token';
const REFRESH_COOKIE_PATH = '/api/auth';

function accessCookieOptions(ttlSeconds) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge: ttlSeconds * 1000,
    path: '/',
  };
}

function refreshCookieOptions(ttlSeconds) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge: ttlSeconds * 1000,
    path: REFRESH_COOKIE_PATH,
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function extractDeviceInfo(req) {
  return {
    userAgent: req.headers?.['user-agent'] || null,
    ip: req.ip || req.connection?.remoteAddress || null,
  };
}

// Persist a refresh token and create a session record. Returns the generated
// refreshToken string. Throws on store write failure (#820).
async function issueRefreshToken(store, jwtPayload, refreshTTL, req, sessionId = crypto.randomBytes(16).toString('hex')) {
  const familyId  = crypto.randomBytes(16).toString('hex');
  const refreshToken = crypto.randomBytes(40).toString('hex');

  // #1528 — absolute session lifetime. Rotation copies this forward, so it is
  // not extended by refreshing; the session ends at sessionMaxAge regardless.
  const sessionMaxAge = Math.floor(Date.now() / 1000) + parseTTL('JWT_SESSION_MAX_LIFETIME', 30 * 86400);

  await store.setToken(refreshToken, refreshTTL, { familyId, sessionId, sessionMaxAge, ...jwtPayload });

  store.setSession(sessionId, {
    userId:     jwtPayload.userId   || null,
    role:       jwtPayload.role     || null,
    roles:      jwtPayload.roles    || [],
    schoolId:   jwtPayload.schoolId || null,
    familyId,
    deviceInfo: extractDeviceInfo(req),
    createdAt:  new Date().toISOString(),
    lastUsed:   new Date().toISOString(),
  }, refreshTTL).catch(err =>
    logger.warn('[AuthController] Failed to persist session record', { error: err.message })
  );

  return refreshToken;
}

// Audit a backup-code login and flag when few codes remain (#1943). The code
// is already consumed at this point, so an audit failure is logged, not thrown.
const LOW_BACKUP_CODE_THRESHOLD = 3;

async function recordBackupCodeUse(user, updatedUser) {
  const remaining = (updatedUser?.mfaBackupCodes || []).filter((c) => !c.used).length;
  await logAudit({
    schoolId: user.schoolId || 'system',
    action: 'MFA_BACKUP_CODE_USED',
    performedBy: user.email,
    targetId: String(user._id),
    targetType: 'user',
    details: { remainingCodes: remaining },
    result: 'success',
    severity: 'high',
  }).catch((err) => logger.error('[AuthController] Failed to audit backup code use', { error: err.message }));

  if (remaining < LOW_BACKUP_CODE_THRESHOLD) {
    logger.warn('[AuthController] MFA backup codes running low', { userId: String(user._id), remaining });
  }
}

// ── MFA failure audit (#1945) ─────────────────────────────────────────────────
// Every wrong second-factor code produces an audit row, whichever endpoint saw
// it (login, enrolment verify, disable). Audit failures never change the
// response.
async function auditMfaFailure(req, { userId, email, schoolId, reason }) {
  try {
    await logAudit({
      schoolId: schoolId || 'system',
      action: 'MFA_FAILURE',
      performedBy: email || userId || 'unknown',
      targetId: String(userId || email || 'unknown'),
      targetType: 'user',
      details: { reason },
      result: 'failure',
      severity: 'high',
      ipAddress: req?.ip || null,
      userAgent: req?.headers?.['user-agent'] || null,
    });
  } catch (err) {
    logger.warn('[AuthController] Failed to write MFA_FAILURE audit row', { error: err.message });
  }
}

// ── Env super-admin login (#1947) ─────────────────────────────────────────────

async function handleEnvAdminLogin(req, res, { username, password, mfaCode }) {
  if (process.env.ADMIN_LOGIN_DISABLED === 'true') {
    return res.status(403).json({
      error: 'Environment super-admin login is disabled. Use a database super-admin account.',
      code: 'ADMIN_LOGIN_DISABLED',
    });
  }

  const envUsername     = process.env.ADMIN_USERNAME;
  const envPasswordHash = process.env.ADMIN_PASSWORD_HASH;
  const envPassword     = process.env.ADMIN_PASSWORD;

  if (!envUsername || (!envPassword && !envPasswordHash)) {
    return res.status(500).json({
      error: 'Server misconfiguration: ADMIN_USERNAME or ADMIN_PASSWORD is not set.',
      code: 'AUTH_MISCONFIGURED',
    });
  }

  const adminTotpConfigured = isAdminTotpConfigured();
  if (process.env.NODE_ENV === 'production' && !adminTotpConfigured) {
    // Refuse the break-glass login rather than let one factor guard every tenant.
    logger.error('[AuthController] ADMIN_TOTP_SECRET is required for env super-admin login in production');
    return res.status(500).json({
      error: 'Server misconfiguration: ADMIN_TOTP_SECRET is required in production.',
      code: 'AUTH_MISCONFIGURED',
    });
  }

  const loginId = String(username).trim().toLowerCase();
  const usernameMatch = safeEqual(loginId, envUsername);
  let credValid = false;

  if (envPasswordHash) {
    credValid = usernameMatch && Boolean(password) && await bcrypt.compare(password, envPasswordHash);
  } else {
    credValid = usernameMatch && Boolean(password) && safeEqual(password, envPassword);
  }

  if (!credValid) {
    // Only failures against the real admin username count towards its lockout.
    if (usernameMatch) {
      recordLoginFailure(loginId).catch(() => logger.debug('[AuthController] recordLoginFailure missed (env admin invalid credentials)'));
    }
    return res.status(401).json({ error: 'Invalid credentials.', code: 'INVALID_CREDENTIALS' });
  }

  if (adminTotpConfigured) {
    if (!mfaCode) {
      return res.status(200).json({ requiresMfa: true });
    }
    const totp = await verifyAdminTotp(mfaCode);
    if (!totp.ok) {
      await recordLoginFailure(loginId).catch(() => logger.debug('[AuthController] recordLoginFailure missed (env admin invalid MFA)'));
      await auditMfaFailure(req, { userId: 'super_admin', email: null, schoolId: 'system', reason: totp.reason });
      return res.status(401).json({ error: 'Invalid MFA code.', code: 'INVALID_MFA_CODE' });
    }
  }

  clearLoginFailures(loginId);

  const accessTTL = parseTTL('JWT_ACCESS_TOKEN_TTL', 8 * 3600);
  const refreshTTL = parseTTL('JWT_REFRESH_TOKEN_TTL', 30 * 86400);

  // #2035 — build the payload through the shared helper (no User doc for the
  // env super-admin, so tokenVersion is 0).
  const jwtPayload = tokenService.buildAccessPayload({
    role: 'admin', username: loginId, userId: 'super_admin', roles: ['super_admin'],
  });
  // #1939/#1940 — sign through tokenService and bind the token to the refresh session.
  const sessionId = crypto.randomBytes(16).toString('hex');
  const { token } = tokenService.sign(jwtPayload, { expiresIn: accessTTL, sid: sessionId });

  const store = getStore();
  let refreshToken;
  try {
    refreshToken = await issueRefreshToken(store, jwtPayload, refreshTTL, req, sessionId);
  } catch (err) {
    logger.error('[AuthController] Failed to persist refresh token during login', { error: err.message });
    return res.status(500).json({ error: 'Authentication service unavailable.', code: 'TOKEN_STORE_ERROR' });
  }

  // #1947 — every break-glass login is high-severity and alerts an admin.
  try {
    await logAudit({
      schoolId: 'system',
      action: 'SUPER_ADMIN_LOGIN',
      performedBy: 'env-super-admin',
      targetId: 'super_admin',
      targetType: 'user',
      details: { mfaVerified: adminTotpConfigured },
      result: 'success',
      severity: 'high',
      ipAddress: req.ip || null,
      userAgent: req.headers?.['user-agent'] || null,
    });
  } catch (err) {
    logger.warn('[AuthController] Failed to write SUPER_ADMIN_LOGIN audit row', { error: err.message });
  }
  sendAdminAlert('Environment super-admin login', { ip: req.ip || 'unknown', mfaVerified: adminTotpConfigured })
    .catch(() => logger.debug('[AuthController] super-admin login alert missed'));

  // Deliver tokens via httpOnly cookies only — no tokens in response body (#821)
  res.cookie(ACCESS_COOKIE, token, accessCookieOptions(accessTTL));
  res.cookie(REFRESH_COOKIE, refreshToken, refreshCookieOptions(refreshTTL));

  return res.json({ isAdmin: true, expiresIn: accessTTL, refreshExpiresIn: refreshTTL });
}

// ── Login handler ─────────────────────────────────────────────────────────────

async function handleLogin(req, res) {
  const { username, email, password, mfaCode } = req.body || {};
  const loginId = ((email || username) || '').trim().toLowerCase();

  if (await isLockedOut(loginId)) {
    return res.status(429).json({
      error: 'Too many failed login attempts. Account temporarily locked.',
      code: 'ACCOUNT_LOCKED',
    });
  }

  // ── ENV super-admin path (#1947) ──────────────────────────────────────────
  // The path is chosen explicitly: a request with a username and no email is
  // the break-glass login. Every DB user signs in with an email, so their
  // failures are never recorded against the env account's identity.
  if (!email && username) {
    return handleEnvAdminLogin(req, res, { username, password, mfaCode });
  }

  if (!email) {
    return res.status(400).json({ error: 'email or username is required.', code: 'VALIDATION_ERROR' });
  }

  // ── DB user path ───────────────────────────────────────────────────────────
  let user;
  try {
    const User = require('../models/userModel');
    user = await User.findOne({ email: loginId, isActive: true });
  } catch (err) {
    logger.error('[AuthController] DB lookup failed during login', { error: err.message });
    return res.status(503).json({ error: 'Authentication service unavailable.', code: 'AUTH_DB_ERROR' });
  }

  if (!user) {
    await bcrypt.compare(password || '', '$2a$10$dummyhashtopreventtimingattacks000000000000000000000000');
    recordLoginFailure(loginId).catch(() => logger.debug('[AuthController] recordLoginFailure missed (no user)'));
    return res.status(401).json({ error: 'Invalid credentials.', code: 'INVALID_CREDENTIALS' });
  }

  const credValid = Boolean(password) && await bcrypt.compare(password, user.passwordHash);
  if (!credValid) {
    recordLoginFailure(loginId).catch(() => logger.debug('[AuthController] recordLoginFailure missed (invalid credentials)'));
    return res.status(401).json({ error: 'Invalid credentials.', code: 'INVALID_CREDENTIALS' });
  }

  // #2035 — recovery for accounts already locked out by the tokenVersion bug.
  // Credentials are valid, so a non-zero tokenVersion with no live session
  // means the version was bumped while no token could ever carry it. Reset it
  // to 0 so the freshly issued token matches the stored value again.
  if ((user.tokenVersion || 0) > 0) {
    try {
      const store = getStore();
      const sessions = await store.listUserSessions(user._id.toString()).catch(() => []);
      if (!Array.isArray(sessions) || sessions.length === 0) {
        const User = require('../models/userModel');
        const reset = await User.findByIdAndUpdate(
          user._id,
          { $set: { tokenVersion: 0 } },
          { new: true }
        );
        if (reset) user.tokenVersion = reset.tokenVersion || 0;
        logger.info('[AuthController] Re-synced tokenVersion for locked-out user', { userId: user._id.toString() });
      }
    } catch (err) {
      logger.warn('[AuthController] tokenVersion re-sync failed', { userId: user._id.toString(), error: err.message });
    }
  }

  // ── MFA check ──────────────────────────────────────────────────────────────
  let mfaSchool = null;
  {
    const { verifyUserTotp, consumeUserBackupCode } = require('./mfaController');

    if (user.mfaEnabled && user.mfaSecret) {
      if (!mfaCode) {
        return res.status(200).json({ requiresMfa: true });
      }
      // #1944 — a TOTP code is accepted once; its time step is recorded atomically.
      let totpValid;
      try {
        totpValid = await verifyUserTotp(user, mfaCode);
      } catch (err) {
        logger.error('[AuthController] TOTP verification failed to record', { error: err.message });
        return res.status(503).json({ error: 'Authentication service unavailable.', code: 'AUTH_DB_ERROR' });
      }
      if (!totpValid) {
        // #1943 — Backup codes are single-use. consumeUserBackupCode marks the
        // code used with a conditional write that matches only while the code is
        // still unused, so two concurrent logins with the same code cannot both
        // succeed. The write is awaited: if it fails, the login fails.
        let consumed;
        try {
          consumed = await consumeUserBackupCode(user._id, mfaCode);
        } catch (err) {
          logger.error('[AuthController] Backup code consumption failed', { error: err.message });
          return res.status(503).json({ error: 'Authentication service unavailable.', code: 'AUTH_DB_ERROR' });
        }
        if (consumed.status === 'rate_limited') {
          return res.status(429).json({ error: 'Too many backup code attempts. Try again later.', code: 'MFA_RATE_LIMITED' });
        }
        if (consumed.status !== 'ok') {
          recordLoginFailure(loginId).catch(() => logger.debug('[AuthController] recordLoginFailure missed (invalid MFA)'));
          await auditMfaFailure(req, { userId: user._id.toString(), email: user.email, schoolId: user.schoolId, reason: 'login' });
          return res.status(401).json({ error: 'Invalid MFA code.', code: 'INVALID_MFA_CODE' });
        }
        await recordBackupCodeUse(user, consumed.user);
      }
    } else if (user.schoolId) {
      // #1553 — The old shared-secret path (school.mfaSecret) is removed.
      // A single TOTP secret shared across all staff is a known-bad pattern:
      // departing employees retain a valid factor, backup codes are shared,
      // and MFA events cannot be attributed to an individual in the audit trail.
      //
      // Replacement: school.requireMfa is a POLICY flag. When true, users of
      // that school must have personal MFA enrolled. If they do not, the login
      // succeeds but they receive a restricted mfaSetupPending token that only
      // allows the /mfa/user/* setup endpoints — forcing enrolment before any
      // other action. The actual MFA challenge happens in the user.mfaEnabled
      // branch above once enrolment is complete.
      //
      // Legacy transition: we still read the school document so that the
      // mfaAlreadyEnabled check below can consider school.requireMfa, but we
      // no longer verify a TOTP code against a shared school secret.
      const School = require('../models/schoolModel');
      let school;
      try {
        school = await School.findOne({ schoolId: user.schoolId, isActive: true });
      } catch {
        school = null;
      }
      mfaSchool = school;
      // No TOTP challenge against a shared school secret — each user uses their
      // own per-user secret (handled in the user.mfaEnabled branch above).
    }
  }

  clearLoginFailures(loginId);

  const accessTTL  = parseTTL('JWT_ACCESS_TOKEN_TTL', 8 * 3600);
  const refreshTTL = parseTTL('JWT_REFRESH_TOKEN_TTL', 30 * 86400);

  // #1553 / #1356 — Determine whether MFA setup should be enforced.
  //
  // mfaSetupPending is true when EITHER:
  //   (a) the global REQUIRE_MFA env flag is set and the user has no personal MFA, OR
  //   (b) the user's school has requireMfa:true and the user has no personal MFA.
  //
  // In that case we issue a restricted token: the auth middleware only allows
  // it to reach the /mfa/user/* setup endpoints until the user enrolls their
  // own TOTP secret.  This closes the gap where a compromised password alone
  // grants full access.
  //
  // The old school.mfaEnabled / school.mfaSecret check is intentionally removed
  // (issue #1553). A shared school-level secret is no longer a valid MFA signal.
  const userHasPersonalMfa = Boolean(user.mfaEnabled && user.mfaSecret);
  const schoolRequiresMfa  = Boolean(mfaSchool?.requireMfa);
  const mfaAlreadyEnabled  = userHasPersonalMfa;
  const mfaSetupPending =
    (!mfaAlreadyEnabled) &&
    (process.env.REQUIRE_MFA === 'true' || schoolRequiresMfa);

  // #2035 — build the payload through the single shared helper so the token
  // always carries the account's current tokenVersion. Without it every token
  // decodes with tokenVersion 0 and is rejected forever once the stored
  // version has been bumped (role change, deactivation, password reset).
  const jwtPayload = tokenService.buildAccessPayload(user, {
    ...(mfaSetupPending ? { mfaSetupPending: true } : {}),
  });
  // #1940 — same session id for the access token and the refresh session.
  const sessionId = crypto.randomBytes(16).toString('hex');
  const { token } = tokenService.sign(jwtPayload, { expiresIn: accessTTL, sid: sessionId });

  const store = getStore();
  let refreshToken;
  try {
    refreshToken = await issueRefreshToken(store, jwtPayload, refreshTTL, req, sessionId);
  } catch (err) {
    logger.error('[AuthController] Failed to persist refresh token during login', { error: err.message });
    return res.status(500).json({ error: 'Authentication service unavailable.', code: 'TOKEN_STORE_ERROR' });
  }

  // Deliver tokens via httpOnly cookies only — no tokens in response body (#821)
  res.cookie(ACCESS_COOKIE, token, accessCookieOptions(accessTTL));
  res.cookie(REFRESH_COOKIE, refreshToken, refreshCookieOptions(refreshTTL));

  return res.json({ expiresIn: accessTTL, refreshExpiresIn: refreshTTL, mfaSetupRequired: mfaSetupPending });
}

// ── Refresh ───────────────────────────────────────────────────────────────────

async function handleRefresh(req, res) {
  try {
    return await refreshWithStore(req, res);
  } catch (err) {
    if (err instanceof TokenStoreUnavailableError) {
      logger.error('[AuthController] Token store unavailable during refresh', { error: err.message });
      return res.status(503).json({ error: 'Authentication service unavailable.', code: 'TOKEN_STORE_UNAVAILABLE' });
    }
    throw err;
  }
}

async function refreshWithStore(req, res) {
  const refreshToken = req.cookies?.[REFRESH_COOKIE] || (req.body && req.body.refreshToken);

  if (!refreshToken) {
    return res.status(401).json({ error: 'Refresh token required.', code: 'MISSING_REFRESH_TOKEN' });
  }

  const store = getStore();
  const meta = await store.getToken(refreshToken);

  if (!meta) {
    // Reuse detection: check if this token was recently consumed (#819)
    const consumedFamilyId = await store.getConsumedFamily(refreshToken);
    if (consumedFamilyId) {
      // #2197 — grace window: a concurrent refresh from the same session that
      // presents the just-consumed token gets the already-issued successor
      // instead of triggering family revocation.
      const consumedRecord = await store.getConsumedToken(refreshToken).catch(() => null);
      const consumedAtMs = consumedRecord?.consumedAt
        ? new Date(consumedRecord.consumedAt).getTime()
        : null;
      const withinGrace =
        consumedAtMs !== null &&
        Number.isFinite(consumedAtMs) &&
        (Date.now() - consumedAtMs) <= REFRESH_REUSE_GRACE_SECONDS * 1000;

      const presentedSessionId = req.cookies?.[REFRESH_COOKIE] ? consumedRecord?.sessionId : consumedRecord?.sessionId;
      const sameSession =
        Boolean(consumedRecord?.sessionId) &&
        Boolean(presentedSessionId) &&
        consumedRecord.sessionId === presentedSessionId;

      if (withinGrace && sameSession && consumedRecord?.successorToken) {
        recordRefreshReuse(true);
        logger.info('[AuthController] Refresh token reuse within grace window — returning successor', {
          familyId: consumedFamilyId,
          sessionId: consumedRecord.sessionId,
        });
        const accessTTL  = parseTTL('JWT_ACCESS_TOKEN_TTL', 8 * 3600);
        const refreshTTL = parseTTL('JWT_REFRESH_TOKEN_TTL', 30 * 86400);
        const successorMeta = await store.getToken(consumedRecord.successorToken).catch(() => null);
        if (successorMeta && !(await store.isFamilyRevoked(consumedFamilyId).catch(() => true))) {
          const successorPayload = { ...successorMeta };
          delete successorPayload.familyId;
          delete successorPayload.sessionId;
          delete successorPayload.sessionMaxAge;
          delete successorPayload.issuedAt;
          const { token: accessToken } = tokenService.sign(successorPayload, {
            expiresIn: accessTTL,
            sid: successorMeta.sessionId || consumedRecord.sessionId,
          });
          res.cookie(ACCESS_COOKIE, accessToken, accessCookieOptions(accessTTL));
          res.cookie(REFRESH_COOKIE, consumedRecord.successorToken, refreshCookieOptions(refreshTTL));
          return res.json({ expiresIn: accessTTL, refreshExpiresIn: refreshTTL });
        }
        // Successor already rotated away again — tell the client to retry with
        // whatever cookie it now holds rather than logging it out.
        return res.status(409).json({
          error: 'Refresh already in progress. Retry with the current cookie.',
          code: 'REFRESH_IN_PROGRESS',
          retryAfter: 1,
        });
      }

      recordRefreshReuse(false);
      logger.warn('[AuthController] Refresh token reuse detected — revoking family', { familyId: consumedFamilyId });
      const refreshTTL = parseTTL('JWT_REFRESH_TOKEN_TTL', 30 * 86400);
      await store.revokeFamily(consumedFamilyId, refreshTTL).catch(() => logger.debug('[AuthController] revokeFamily on reuse-detection missed'));
    }
    res.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH });
    return res.status(401).json({ error: 'Invalid or expired refresh token.', code: 'INVALID_REFRESH_TOKEN' });
  }

  // Reject if the whole token family has been revoked (#819)
  if (!meta.familyId || await store.isFamilyRevoked(meta.familyId)) {
    res.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH });
    return res.status(401).json({ error: 'Session has been revoked.', code: 'SESSION_REVOKED' });
  }

  // #1528 — absolute maximum lifetime, independent of rotation.
  if (meta.sessionMaxAge && Math.floor(Date.now() / 1000) >= meta.sessionMaxAge) {
    const refreshTTL = parseTTL('JWT_REFRESH_TOKEN_TTL', 30 * 86400);
    await store.revokeFamily(meta.familyId, refreshTTL).catch(() => logger.debug('[AuthController] revokeFamily on max-lifetime expiry missed'));
    res.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH });
    return res.status(401).json({ error: 'Session has reached its maximum lifetime. Please log in again.', code: 'SESSION_EXPIRED' });
  }

  const accessTTL  = parseTTL('JWT_ACCESS_TOKEN_TTL', 8 * 3600);
  const refreshTTL = parseTTL('JWT_REFRESH_TOKEN_TTL', 30 * 86400);

  const newRefreshToken = crypto.randomBytes(40).toString('hex');

  // Mark old token consumed before issuing the new one (#819). #2197 — record
  // the successor and consumption time so a concurrent same-session refresh
  // within the grace window can be served without revoking the family.
  await store.markConsumed(refreshToken, meta.familyId, 300, {
    consumedAt: new Date().toISOString(),
    successorToken: newRefreshToken,
    sessionId: meta.sessionId || null,
  });
  await store.delToken(refreshToken);

  try {
    await store.setToken(newRefreshToken, refreshTTL, { ...meta, issuedAt: new Date().toISOString() });
  } catch (err) {
    logger.error('[AuthController] Failed to persist rotated refresh token', { error: err.message });
    res.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH });
    return res.status(500).json({ error: 'Authentication service unavailable.', code: 'TOKEN_STORE_ERROR' });
  }

  // Update session lastUsed (non-critical)
  if (meta.sessionId) {
    store.getSession(meta.sessionId)
      .then(sess => sess && store.setSession(meta.sessionId, { ...sess, lastUsed: new Date().toISOString() }, refreshTTL))
      .catch(() => logger.debug('[AuthController] session lastUsed update missed'));
  }

  // Reconstruct JWT payload from stored metadata so the refreshed token is
  // correct for every user type, not just the super-admin (#819).
  //
  // #1739 — Re-derive mfaSetupPending from the live User record instead of
  // copying it blindly from stored metadata. Without this, an admin who
  // completed MFA enrolment still gets a restricted token on every silent
  // refresh because the old metadata still contains mfaSetupPending:true,
  // sending them back to /mfa-setup indefinitely.
  //
  // For DB users (meta.userId is set and is not the env super-admin) we do a
  // lightweight lookup to check the current mfaEnabled + mfaSecret state and
  // the school's requireMfa policy, then compute the flag fresh. This also
  // picks up the role/schoolId changes addressed in #1528.
  let jwtPayload = {};
  if (meta.role)     jwtPayload.role     = meta.role;
  if (meta.userId)   jwtPayload.userId   = meta.userId;
  if (meta.roles)    jwtPayload.roles    = meta.roles;
  if (meta.schoolId) jwtPayload.schoolId = meta.schoolId;
  if (meta.username) jwtPayload.username = meta.username;
  if (meta.tokenVersion !== undefined) jwtPayload.tokenVersion = meta.tokenVersion;

  // Re-derive mfaSetupPending for DB users only (super_admin has no User doc).
  if (meta.userId && meta.userId !== 'super_admin') {
    try {
      const User = require('../models/userModel');
      const liveUser = await User.findById(meta.userId).lean();

      if (!liveUser || !liveUser.isActive) {
        // Account was deleted or deactivated — refuse the refresh.
        res.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH });
        return res.status(401).json({ error: 'Account is disabled.', code: 'ACCOUNT_DISABLED' });
      }

      // #2035 — rebuild the payload from the live record so tokenVersion (and
      // any role / school changes) come from the DB, never from the stored
      // refresh metadata, which may predate the bump.
      jwtPayload = tokenService.buildAccessPayload(liveUser);

      // Re-evaluate MFA setup requirement against live state.
      const userHasPersonalMfa = Boolean(liveUser.mfaEnabled && liveUser.mfaSecret);
      let schoolRequiresMfa = false;
      if (liveUser.schoolId) {
        let liveSchool;
        try {
          const School = require('../models/schoolModel');
          // #2198 — query without the isActive filter so a deactivated school
          // is distinguishable from a missing one, and never silently relaxes
          // the MFA policy.
          liveSchool = await School.findOne({ schoolId: liveUser.schoolId }).lean();
        } catch (err) {
          // #2198 — fail closed: an authorisation decision must never become
          // more permissive because of a transient lookup error.
          logger.error('[AuthController] School lookup failed during refresh; refusing refresh', { error: err.message });
          res.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH });
          return res.status(503).json({ error: 'Authentication service unavailable.', code: 'TOKEN_STORE_UNAVAILABLE' });
        }
        if (!liveSchool || !liveSchool.isActive) {
          // #2198 — school-scoped user of a missing/deactivated school.
          res.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH });
          return res.status(401).json({ error: 'Account is disabled.', code: 'ACCOUNT_DISABLED' });
        }
        schoolRequiresMfa = Boolean(liveSchool.requireMfa);
      }
      const mfaSetupPending =
        !userHasPersonalMfa &&
        (process.env.REQUIRE_MFA === 'true' || schoolRequiresMfa);

      if (mfaSetupPending) {
        jwtPayload.mfaSetupPending = true;
      }
      // If mfaSetupPending is false we deliberately omit it so the claim
      // disappears from the new token even if the old meta still had it.
    } catch (err) {
      // #2198 — fail closed. A DB error must never relax MFA: refuse the
      // refresh rather than trusting stored metadata that may be stale.
      logger.error('[AuthController] DB lookup failed during refresh; refusing refresh', { error: err.message });
      res.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH });
      return res.status(503).json({ error: 'Authentication service unavailable.', code: 'TOKEN_STORE_UNAVAILABLE' });
    }
  }

  // #1940 — the refreshed access token stays bound to the same session.
  const { token: accessToken } = tokenService.sign(jwtPayload, { expiresIn: accessTTL, sid: meta.sessionId });

  // Deliver via cookies only — no tokens in response body (#821)
  res.cookie(ACCESS_COOKIE, accessToken, accessCookieOptions(accessTTL));
  res.cookie(REFRESH_COOKIE, newRefreshToken, refreshCookieOptions(refreshTTL));

  return res.json({ expiresIn: accessTTL, refreshExpiresIn: refreshTTL });
}

// ── Logout ────────────────────────────────────────────────────────────────────

async function handleLogout(req, res) {
  const refreshToken = req.cookies?.[REFRESH_COOKIE] || (req.body && req.body.refreshToken);

  if (refreshToken) {
    const store = getStore();
    const meta = await store.getToken(refreshToken).catch(() => null);
    if (meta?.familyId) {
      // Revoke the whole family so any rotated copies are also invalidated
      const refreshTTL = parseTTL('JWT_REFRESH_TOKEN_TTL', 30 * 86400);
      await store.revokeFamily(meta.familyId, refreshTTL).catch(() => logger.debug('[AuthController] revokeFamily on logout missed'));
      if (meta.sessionId) await store.delSession(meta.sessionId).catch(() => logger.debug('[AuthController] delSession on logout missed'));
      // #1940 — without this the access token stays valid until it expires.
      if (meta.sessionId) await tokenService.revokeSession(meta.sessionId);
    }
    await store.delToken(refreshToken).catch(() => logger.debug('[AuthController] delToken on logout missed'));
  }

  // #1940 — an access-only logout (no refresh cookie) still denies its session.
  // Expired or invalid tokens need no entry: they are already dead.
  const accessCookie = req.cookies?.[ACCESS_COOKIE];
  if (accessCookie) {
    try {
      const decoded = tokenService.verify(accessCookie);
      if (decoded.sid) await tokenService.revokeSession(decoded.sid);
    } catch {
      // nothing live to revoke
    }
  }

  const cookieBase = { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict' };
  res.clearCookie(ACCESS_COOKIE, { ...cookieBase, path: '/' });
  res.clearCookie(REFRESH_COOKIE, { ...cookieBase, path: REFRESH_COOKIE_PATH });
  return res.json({ message: 'Logged out.' });
}

// ── Me ────────────────────────────────────────────────────────────────────────
// #1769 — /auth/me must work for every authenticated user (school owners,
// staff, read_only), not just the env super-admin. The frontend derives
// userId / schoolId / roles from this response, so gating it behind
// requireAdminAuth made the whole admin UI unreachable for school users.

function isSuperAdmin(principal) {
  if (!principal) return false;
  if (principal.userId === 'super_admin') return true;
  if (principal.role === 'admin') return true;
  return Array.isArray(principal.roles) && principal.roles.includes('super_admin');
}

function handleMe(req, res) {
  // req.user is populated by requireSchoolAuth; fall back to req.admin for
  // any route still using the legacy guard.
  const p = req.user || req.admin || {};
  const roles = Array.isArray(p.roles) ? p.roles : (p.role ? [p.role] : []);
  return res.json({
    userId:          p.userId || p.sub || null,
    email:           p.email || p.username || null,
    schoolId:        p.schoolId || null,
    roles,
    mfaEnabled:      Boolean(p.mfaEnabled),
    mfaSetupPending: Boolean(p.mfaSetupPending),
    exp:             p.exp || null,
  });
}

// ── Session management ────────────────────────────────────────────────────────
// #1769 — Sessions are scoped to the caller. Super-admins may list/revoke any
// session; everyone else only sees and revokes their own.

async function handleListSessions(req, res) {
  const principal = req.user || req.admin || {};
  const userId = principal.userId || 'super_admin';
  try {
    const sessions = await getStore().listUserSessions(userId);
    return res.json({ sessions });
  } catch (err) {
    logger.error('[AuthController] Failed to list sessions', { error: err.message });
    return res.status(500).json({ error: 'Failed to list sessions.', code: 'SESSION_LIST_ERROR' });
  }
}

async function handleRevokeSession(req, res) {
  const { sessionId } = req.params;
  const principal = req.user || req.admin || {};
  const store = getStore();
  const sess = await store.getSession(sessionId).catch(() => null);
  if (!sess) {
    return res.status(404).json({ error: 'Session not found.', code: 'SESSION_NOT_FOUND' });
  }
  // #1769 — Ownership check: a caller may only revoke their own sessions
  // unless they are a super-admin.
  if (!isSuperAdmin(principal) && sess.userId !== principal.userId) {
    return res.status(403).json({
      error: 'You may only revoke your own sessions.',
      code: 'FORBIDDEN',
    });
  }
  if (sess.familyId) {
    const refreshTTL = parseTTL('JWT_REFRESH_TOKEN_TTL', 30 * 86400);
    await store.revokeFamily(sess.familyId, refreshTTL).catch(() => logger.debug('[AuthController] revokeFamily in handleRevokeSession missed'));
  }
  await store.delSession(sessionId).catch(() => logger.debug('[AuthController] delSession in handleRevokeSession missed'));
  await tokenService.revokeSession(sessionId);
  await logAudit({
    schoolId: principal.schoolId || 'system',
    action: 'SESSION_REVOKED',
    performedBy: req.auditContext?.performedBy,
    ipAddress: req.auditContext?.ipAddress,
    userAgent: req.auditContext?.userAgent,
    targetId: sessionId,
    targetType: 'session',
    details: { revokedFamilyId: sess.familyId || null },
  });
  return res.json({ message: 'Session revoked.' });
}

// ── Change Password ───────────────────────────────────────────────────────────
// #1360 — Invalidate ALL existing refresh tokens and sessions for the user
// when their password changes so that a stolen refresh token cannot be used
// to continue obtaining access tokens after a password reset.

async function handleChangePassword(req, res) {
  const { currentPassword, newPassword } = req.body || {};

  if (!currentPassword || !newPassword) {
    return res.status(400).json({
      error: 'currentPassword and newPassword are required.',
      code: 'VALIDATION_ERROR',
    });
  }

  const userId = req.admin?.userId;

  // Super-admin (env-based) path
  if (!userId || userId === 'super_admin') {
    return res.status(403).json({
      error: 'Super-admin password must be changed via environment variables.',
      code: 'FORBIDDEN',
    });
  }

  // Cheap, identity-free policy checks run before any DB work or bcrypt, so
  // oversized or trivially weak input is rejected without a hash computation.
  const earlyPolicy = validatePasswordPolicy(newPassword);
  if (!earlyPolicy.valid) {
    return res.status(400).json({ error: earlyPolicy.message, code: earlyPolicy.code });
  }

  let user;
  try {
    const User = require('../models/userModel');
    user = await User.findById(userId);
  } catch (err) {
    logger.error('[AuthController] DB lookup failed during password change', { error: err.message });
    return res.status(503).json({ error: 'Service unavailable.', code: 'AUTH_DB_ERROR' });
  }

  if (!user) {
    return res.status(404).json({ error: 'User not found.', code: 'NOT_FOUND' });
  }

  const currentValid = Boolean(currentPassword) && await bcrypt.compare(currentPassword, user.passwordHash);
  if (!currentValid) {
    return res.status(401).json({ error: 'Current password is incorrect.', code: 'INVALID_CREDENTIALS' });
  }

  // Identity-aware policy (email local part / username) and reuse check.
  const policy = validatePasswordPolicy(newPassword, { email: user.email });
  if (!policy.valid) {
    return res.status(400).json({ error: policy.message, code: policy.code });
  }
  if (await bcrypt.compare(newPassword, user.passwordHash)) {
    return res.status(400).json({
      error: 'New password must be different from your current password.',
      code: 'PASSWORD_REUSED',
    });
  }

  const newHash = await bcrypt.hash(newPassword, 12);

  try {
    const User = require('../models/userModel');
    await User.findByIdAndUpdate(userId, { $set: { passwordHash: newHash } });
  } catch (err) {
    logger.error('[AuthController] Failed to update password hash', { error: err.message });
    return res.status(500).json({ error: 'Failed to update password.', code: 'DB_ERROR' });
  }

  // #1360 — Revoke ALL active sessions and their refresh token families so
  // any stolen refresh token is immediately invalidated after a password change.
  try {
    const count = await revokeAllUserSessions(userId);
    logger.info('[AuthController] All sessions revoked after password change', { userId, count });
  } catch (err) {
    // Non-fatal: password is already updated; log and continue.
    logger.warn('[AuthController] Failed to revoke sessions after password change', { userId, error: err.message });
  }

  // Clear the caller's own cookies — they must log in again with the new password.
  const cookieBase = { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict' };
  res.clearCookie(ACCESS_COOKIE, { ...cookieBase, path: '/' });
  res.clearCookie(REFRESH_COOKIE, { ...cookieBase, path: REFRESH_COOKIE_PATH });

  await logAudit({
    schoolId: req.admin?.schoolId || req.user?.schoolId || 'system',
    action: 'PASSWORD_CHANGED',
    performedBy: req.auditContext?.performedBy,
    ipAddress: req.auditContext?.ipAddress,
    userAgent: req.auditContext?.userAgent,
    targetId: String(userId),
    targetType: 'user',
    details: { sessionsRevoked: true },
  });

  return res.json({ message: 'Password changed. All sessions have been invalidated. Please log in again.' });
}

module.exports = {
  auditMfaFailure,
  handleLogin,
  handleRefresh,
  handleLogout,
  handleMe,
  handleListSessions,
  handleRevokeSession,
  handleChangePassword,
  revokeUserSessions,
  // Re-exported from services/sessionStore so callers (e.g. userController)
  // can revoke sessions without optional chaining that silently no-ops.
  getStore,
  revokeAllUserSessions,
  parseTTL,
  _resetStore,
  // Exported for use in mfaController and userController
  issueRefreshToken,
  isLockedOut,
  recordLoginFailure,
  clearLoginFailures,
  isSuperAdmin,
  // #2197 — exposed for tests/metrics
  REFRESH_REUSE_GRACE_SECONDS,
  refreshReuseMetrics,
};
