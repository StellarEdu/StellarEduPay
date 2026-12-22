'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const Joi = require('joi');
const User = require('../models/userModel');
const config = require('../config');
const logger = require('../utils/logger').child('UserController');
const { logAudit } = require('../services/auditService');
const { sendEmail } = require('../services/email');
const { renderEmailTemplate } = require('../services/emailTemplateService');
const { revokeAllUserSessions } = require('../services/sessionStore');
const { validatePasswordPolicy } = require('../utils/passwordPolicy');
const { maskEmail, hashIp } = require('../utils/piiRedaction');
const { emailSendFailuresTotal } = require('../metrics');

// ── Password policy ────────────────────────────────────────────────────────────


// ── Body validation schemas ────────────────────────────────────────────────────
const updateSchoolUserSchema = Joi.object({
  roles: Joi.array()
    .items(Joi.string().valid('owner', 'staff', 'read_only'))
    .min(1)
    .optional(),
  isActive: Joi.boolean().optional(),
}).min(1);

const emailBodySchema = Joi.object({
  email: Joi.string().trim().lowercase().email().max(254).required(),
});

// ── Token generation and storage ───────────────────────────────────────────────
function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// ── Public URL helper ──────────────────────────────────────────────────────────
function getAppUrl() {
  const baseUrl = (config && config.APP_URL) || process.env.APP_URL;
  if (!baseUrl) {
    // Should never happen in production (boot fails), but keep a safe fallback for dev/test.
    return 'http://localhost:3000';
  }
  return String(baseUrl).replace(/\/+$/, '');
}

// ── Session revocation helper ──────────────────────────────────────────────────
async function revokeUserSessions(userId) {
  const userIdStr = userId.toString();

  // Bump tokenVersion so any outstanding access tokens are rejected by the auth middleware.
  try {
    await User.findByIdAndUpdate(userIdStr, { $inc: { tokenVersion: 1 } });
  } catch (err) {
    logger.warn('[UserController] Failed to bump tokenVersion', { error: err.message, userId: userIdStr });
  }

  // Revoke refresh-token sessions and families.
  try {
    const authController = require('./authController');
    const store = authController.getStore?.() || null;
    if (store) {
      const refreshTTL = authController.parseTTL?.('JWT_REFRESH_TOKEN_TTL', 30 * 86400) || 30 * 86400;
      const sessions = await store.listUserSessions(userIdStr);
      await Promise.all(
        sessions.map(async ({ sessionId, familyId }) => {
          if (familyId) await store.revokeFamily(familyId, refreshTTL).catch(() => {});
          await store.delSession(sessionId).catch(() => {});
        })
      );
    }
  } catch (err) {
    logger.warn('[UserController] Failed to revoke sessions', { error: err.message, userId: userIdStr });
  }
}

// ── Email dispatch helper (async, non-blocking) ────────────────────────────────
function dispatchEmail(payload, category = 'unknown') {
  // Fire-and-forget: never await in the request path so latency is identical
  // regardless of whether the account exists.
  setImmediate(() => {
    Promise.resolve()
      .then(() => sendEmail(payload))
      .catch(err => {
        try {
          emailSendFailuresTotal.inc({ category });
        } catch (_) {
          // Metrics must never break email dispatch.
        }
        logger.error('[UserController] Failed to send email', {
          error: err.message,
          to: maskEmail(payload?.to),
          category,
        });
      });
  });
}

// ── Super-admin endpoints: /api/admin/users ────────────────────────────────────

async function createUser(req, res) {
  const { email, schoolId, roles } = req.body;

  if (!email || !schoolId || !roles || !Array.isArray(roles) || roles.length === 0) {
    return res.status(400).json({
      error: 'email, schoolId, and roles are required.',
      code: 'VALIDATION_ERROR',
    });
  }

  const normalizedEmail = email.trim().toLowerCase();

  // Validate roles
  const validRoles = ['super_admin', 'owner', 'staff', 'read_only'];
  const invalidRoles = roles.filter(r => !validRoles.includes(r));
  if (invalidRoles.length > 0) {
    return res.status(400).json({
      error: `Invalid roles: ${invalidRoles.join(', ')}`,
      code: 'INVALID_ROLES',
    });
  }

  // Check if user already exists
  const existing = await User.findOne({ email: normalizedEmail });
  if (existing) {
    return res.status(409).json({
      error: 'User with this email already exists.',
      code: 'USER_EXISTS',
    });
  }

  // Generate invitation token
  const invitationToken = generateToken();
  const invitationTokenHash = hashToken(invitationToken);
  const invitationExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

  // Create user with temporary password (invitation flow)
  const tempPasswordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);

  const user = new User({
    email: normalizedEmail,
    passwordHash: tempPasswordHash,
    schoolId,
    roles,
    isActive: false, // inactive until password is set
    invitationToken: invitationTokenHash,
    invitationExpires,
  });

  await user.save();

  // Send invitation email
  const baseUrl = getAppUrl();
  const invitationLink = `${baseUrl}/set-password#token=${invitationToken}`;

  try {
    const { html, text, subject } = await renderEmailTemplate('invitation', {
      locale: user.emailLocale,
      roles,
      invitationLink,
      expiresInDays: 7,
    });
    dispatchEmail({ to: normalizedEmail, subject, html, text }, 'invitation');
  } catch (err) {
    logger.warn('[UserController] Failed to render invitation email', { error: err.message, email: maskEmail(normalizedEmail) });
  }

  await logAudit({
    schoolId: req.admin?.schoolId || 'system',
    action: 'user_created',
    performedBy: req.admin?.userId || 'super_admin',
    targetId: user._id.toString(),
    targetType: 'user',
    details: { email: normalizedEmail, schoolId, roles },
    result: 'success',
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  return res.status(201).json({
    message: 'User created. Invitation email sent.',
    userId: user._id,
    email: user.email,
    invitationExpires,
  });
}

// ── User list pagination helpers ───────────────────────────────────────────────
const USER_LIST_MAX_LIMIT = 200;
const USER_LIST_DEFAULT_LIMIT = 50;

// Allowlist of fields exposed by user list endpoints (#2250).
const USER_LIST_PROJECTION = {
  email: 1,
  name: 1,
  roles: 1,
  status: 1,
  isActive: 1,
  lastLoginAt: 1,
  createdAt: 1,
  mfaEnabled: 1,
};

// Fields returned to clients — strictly allowlisted (#2250).
const USER_LIST_FIELDS = [
  'email',
  'name',
  'roles',
  'status',
  'isActive',
  'lastLoginAt',
  'createdAt',
  'mfaEnabled',
];

function toUserListEntry(doc) {
  const entry = {};
  for (const field of USER_LIST_FIELDS) {
    if (doc[field] !== undefined) entry[field] = doc[field];
  }
  if (entry.status === undefined) {
    entry.status = doc.isActive === false ? 'inactive' : 'active';
  }
  return entry;
}

function encodeUserCursor(user) {
  return Buffer.from(JSON.stringify({
    createdAt: user.createdAt,
    _id: String(user._id),
  })).toString('base64');
}

function decodeUserCursor(token) {
  if (!token) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(token), 'base64').toString('utf-8'));
    if (!parsed || !parsed.createdAt || !parsed._id) return null;
    return { createdAt: new Date(parsed.createdAt), _id: parsed._id };
  } catch {
    return null;
  }
}

function parseUserListLimit(raw) {
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return USER_LIST_DEFAULT_LIMIT;
  return Math.min(parsed, USER_LIST_MAX_LIMIT);
}

/**
 * Build the shared filter for user list endpoints.
 * Supports role, status (active|inactive) and q (email substring) filters.
 */
function buildUserListFilter(baseFilter, query = {}) {
  const filter = { ...baseFilter };
  const { role, status, isActive, q } = query;

  if (role) filter.roles = role;
  if (status === 'active') filter.isActive = true;
  else if (status === 'inactive') filter.isActive = false;
  else if (isActive !== undefined) filter.isActive = isActive === 'true';

  if (q && String(q).trim()) {
    const escaped = String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.email = { $regex: escaped, $options: 'i' };
  }

  return filter;
}

/**
 * Cursor-paginated user query. Stable order: createdAt desc, _id desc.
 */
async function queryUserPage(baseFilter, query = {}) {
  const limit = parseUserListLimit(query.limit);
  const filter = buildUserListFilter(baseFilter, query);

  const cursor = decodeUserCursor(query.cursor);
  if (cursor) {
    filter.$or = [
      { createdAt: { $lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, _id: { $lt: cursor._id } },
    ];
  }

  const docs = await User.find(filter)
    .select(USER_LIST_PROJECTION)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .lean();

  const hasMore = docs.length > limit;
  const page = hasMore ? docs.slice(0, limit) : docs;
  const nextCursor = hasMore && page.length > 0 ? encodeUserCursor(page[page.length - 1]) : null;

  return { users: page, nextCursor, limit };
}

async function listUsers(req, res) {
  const { schoolId } = req.query;
  const baseFilter = {};
  if (schoolId) baseFilter.schoolId = schoolId;

  const { users, nextCursor, limit } = await queryUserPage(baseFilter, req.query);

  return res.json({ users, nextCursor, limit });
}

async function getUser(req, res) {
  const { userId } = req.params;

  const user = await User.findById(userId).select('-passwordHash -invitationToken -resetToken');
  if (!user) {
    return res.status(404).json({ error: 'User not found.', code: 'NOT_FOUND' });
  }

  return res.json({ user });
}

async function updateUser(req, res) {
  const { userId } = req.params;
  const { roles, isActive } = req.body;

  const user = await User.findById(userId);
  if (!user) {
    return res.status(404).json({ error: 'User not found.', code: 'NOT_FOUND' });
  }

  const updates = {};
  if (roles !== undefined) {
    const validRoles = ['super_admin', 'owner', 'staff', 'read_only'];
    const invalidRoles = roles.filter(r => !validRoles.includes(r));
    if (invalidRoles.length > 0) {
      return res.status(400).json({
        error: `Invalid roles: ${invalidRoles.join(', ')}`,
        code: 'INVALID_ROLES',
      });
    }
    updates.roles = roles;
  }
  if (isActive !== undefined) updates.isActive = isActive;

  await User.findByIdAndUpdate(userId, { $set: updates });

  // Any change to roles or isActive must revoke sessions immediately.
  if (updates.roles !== undefined || updates.isActive !== undefined) {
    await revokeUserSessions(userId);
  }

  // Deactivating a user must invalidate every existing session and refresh token.
  if (isActive === false) {
    await revokeAllUserSessions(userId);
  }

  await logAudit({
    schoolId: user.schoolId || 'system',
    action: 'user_updated',
    performedBy: req.admin?.userId || 'super_admin',
    targetId: userId,
    targetType: 'user',
    details: updates,
    result: 'success',
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  return res.json({ message: 'User updated successfully.' });
}

async function deleteUser(req, res) {
  const { userId } = req.params;

  const user = await User.findById(userId);
  if (!user) {
    return res.status(404).json({ error: 'User not found.', code: 'NOT_FOUND' });
  }

  // Revoke sessions before deletion so outstanding tokens cannot be used.
  await revokeUserSessions(userId);

  await User.findByIdAndDelete(userId);

  // Deleting a user must invalidate every existing session and refresh token.
  await revokeAllUserSessions(userId);

  await logAudit({
    schoolId: user.schoolId || 'system',
    action: 'user_deleted',
    performedBy: req.admin?.userId || 'super_admin',
    targetId: userId,
    targetType: 'user',
    details: { email: user.email },
    result: 'success',
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  return res.json({ message: 'User deleted successfully.' });
}

// ── School-owner endpoints: /api/schools/:schoolId/users ───────────────────────

async function createSchoolUser(req, res) {
  const { schoolId } = req.params;
  const { email, roles } = req.body;

  // Ensure the requesting user is managing their own school
  if (req.user?.schoolId && req.user.schoolId !== schoolId) {
    return res.status(403).json({
      error: 'You can only create users for your own school.',
      code: 'FORBIDDEN',
    });
  }

  if (!email || !roles || !Array.isArray(roles) || roles.length === 0) {
    return res.status(400).json({
      error: 'email and roles are required.',
      code: 'VALIDATION_ERROR',
    });
  }

  const normalizedEmail = email.trim().toLowerCase();

  // School owners cannot grant super_admin
  if (roles.includes('super_admin')) {
    return res.status(403).json({
      error: 'School owners cannot grant super_admin role.',
      code: 'FORBIDDEN',
    });
  }

  const validRoles = ['owner', 'staff', 'read_only'];
  const invalidRoles = roles.filter(r => !validRoles.includes(r));
  if (invalidRoles.length > 0) {
    return res.status(400).json({
      error: `Invalid roles for school users: ${invalidRoles.join(', ')}`,
      code: 'INVALID_ROLES',
    });
  }

  // Check if user already exists
  const existing = await User.findOne({ email: normalizedEmail });
  if (existing) {
    return res.status(409).json({
      error: 'User with this email already exists.',
      code: 'USER_EXISTS',
    });
  }

  // Generate invitation token
  const invitationToken = generateToken();
  const invitationTokenHash = hashToken(invitationToken);
  const invitationExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  const tempPasswordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);

  const user = new User({
    email: normalizedEmail,
    passwordHash: tempPasswordHash,
    schoolId,
    roles,
    isActive: false,
    invitationToken: invitationTokenHash,
    invitationExpires,
  });

  await user.save();

  // Send invitation email
  const baseUrl = getAppUrl();
  const invitationLink = `${baseUrl}/set-password#token=${invitationToken}`;

  try {
    const { html, text, subject } = await renderEmailTemplate('invitation', {
      locale: user.emailLocale,
      roles,
      invitationLink,
      expiresInDays: 7,
    });
    dispatchEmail({ to: normalizedEmail, subject, html, text }, 'invitation');
  } catch (err) {
    logger.warn('[UserController] Failed to render invitation email', { error: err.message, email: maskEmail(normalizedEmail) });
  }

  await logAudit({
    schoolId,
    action: 'user_created',
    performedBy: req.user?.userId || req.admin?.userId,
    targetId: user._id.toString(),
    targetType: 'user',
    details: { email: normalizedEmail, schoolId, roles },
    result: 'success',
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  return res.status(201).json({
    message: 'User invited successfully.',
    userId: user._id,
    email: user.email,
    invitationExpires,
  });
}

async function listSchoolUsers(req, res) {
  const { schoolId } = req.params;

  // Ensure the requesting user is managing their own school
  if (req.user?.schoolId && req.user.schoolId !== schoolId) {
    return res.status(403).json({
      error: 'You can only view users for your own school.',
      code: 'FORBIDDEN',
    });
  }

  const { users, nextCursor, limit } = await queryUserPage({ schoolId }, req.query);

  return res.json({ users, nextCursor, limit });
}

async function updateSchoolUser(req, res) {
  const { schoolId, userId } = req.params;

  // Validate body
  const { value, error } = updateSchoolUserSchema.validate(req.body || {}, {
    abortEarly: false,
    stripUnknown: true,
  });
  if (error) {
    return res.status(400).json({
      error: error.details.map(d => d.message).join('; '),
      code: 'VALIDATION_ERROR',
    });
  }

  const { roles, isActive } = value;

  const user = await User.findById(userId);
  if (!user) {
    return res.status(404).json({ error: 'User not found.', code: 'NOT_FOUND' });
  }

  // Ensure the user belongs to the school
  if (user.schoolId !== schoolId) {
    return res.status(403).json({
      error: 'User does not belong to this school.',
      code: 'FORBIDDEN',
    });
  }

  // Ensure the requesting user is managing their own school
  if (req.user?.schoolId && req.user.schoolId !== schoolId) {
    return res.status(403).json({
      error: 'You can only manage users for your own school.',
      code: 'FORBIDDEN',
    });
  }

  const requestingUserId = req.user?.userId || req.admin?.userId;
  const isSelf = requestingUserId && requestingUserId.toString() === userId.toString();

  // Forbid self-demotion and self-deactivation
  if (isSelf) {
    if (roles !== undefined && !roles.includes('owner')) {
      return res.status(409).json({
        error: 'You cannot remove your own owner role.',
        code: 'SELF_DEMOTION_FORBIDDEN',
      });
    }
    if (isActive === false) {
      return res.status(409).json({
        error: 'You cannot deactivate your own account.',
        code: 'SELF_DEACTIVATION_FORBIDDEN',
      });
    }
  }

  const updates = {};
  if (roles !== undefined) {
    // School owners cannot grant super_admin
    if (roles.includes('super_admin')) {
      return res.status(403).json({
        error: 'School owners cannot grant super_admin role.',
        code: 'FORBIDDEN',
      });
    }
    updates.roles = roles;
  }
  if (isActive !== undefined) updates.isActive = isActive;

  // Last-owner protection: refuse if the change would leave zero active owners.
  const removesOwnerRole = updates.roles !== undefined && !updates.roles.includes('owner');
  const deactivates = updates.isActive === false;
  const currentlyOwner = Array.isArray(user.roles) && user.roles.includes('owner');
  const currentlyActive = user.isActive === true;

  if (currentlyOwner && currentlyActive && (removesOwnerRole || deactivates)) {
    const activeOwnerCount = await User.countDocuments({
      schoolId,
      roles: 'owner',
      isActive: true,
    });
    if (activeOwnerCount <= 1) {
      return res.status(409).json({
        error: 'Cannot remove or deactivate the last active owner of the school.',
        code: 'LAST_OWNER',
      });
    }
  }

  await User.findByIdAndUpdate(userId, { $set: updates });

  // Any change to roles or isActive must revoke sessions immediately.
  if (updates.roles !== undefined || updates.isActive !== undefined) {
    await revokeUserSessions(userId);
  }

  // Deactivating a user must invalidate every existing session and refresh token.
  if (isActive === false) {
    await revokeAllUserSessions(userId);
  }

  await logAudit({
    schoolId,
    action: 'user_updated',
    performedBy: requestingUserId,
    targetId: userId,
    targetType: 'user',
    details: updates,
    result: 'success',
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  return res.json({ message: 'User updated successfully.' });
}

// ── Password flows ─────────────────────────────────────────────────────────────

async function setPassword(req, res) {
  const { token, password } = req.body;

  if (!token || !password) {
    return res.status(400).json({
      error: 'token and password are required.',
      code: 'VALIDATION_ERROR',
    });
  }

  // Identity-free checks first (cheap, no DB), then identity-aware once the
  // invitation resolves to a user (#1948).
  const earlyPolicy = validatePasswordPolicy(password);
  if (!earlyPolicy.valid) {
    return res.status(400).json({ error: earlyPolicy.message, code: earlyPolicy.code });
  }

  const tokenHash = hashToken(token);
  const user = await User.findOne({
    invitationToken: tokenHash,
    invitationExpires: { $gt: new Date() },
  });

  if (!user) {
    return res.status(400).json({
      error: 'Invalid or expired invitation token.',
      code: 'INVALID_TOKEN',
    });
  }

  const policy = validatePasswordPolicy(password, { email: user.email });
  if (!policy.valid) {
    return res.status(400).json({ error: policy.message, code: policy.code });
  }

  const passwordHash = await bcrypt.hash(password, 12);

  await User.findByIdAndUpdate(user._id, {
    $set: { passwordHash, isActive: true },
    $unset: { invitationToken: '', invitationExpires: '' },
  });

  await logAudit({
    schoolId: user.schoolId || 'system',
    action: 'password_set',
    performedBy: user._id.toString(),
    targetId: user._id.toString(),
    targetType: 'user',
    details: { email: user.email },
    result: 'success',
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  return res.json({ message: 'Password set successfully. You can now log in.' });
}

async function requestPasswordReset(req, res) {
  const genericMessage = 'If an account exists with that email, a password reset link has been sent.';

  // Guard against non-string bodies and validate email format.
  const { value, error } = emailBodySchema.validate(req.body || {}, {
    abortEarly: true,
    stripUnknown: true,
  });
  if (error) {
    // Return the same generic response to avoid account enumeration.
    return res.json({ message: genericMessage });
  }

  const normalizedEmail = value.email;

  const user = await User.findOne({ email: normalizedEmail, isActive: true });

  if (!user) {
    // Generic response to avoid account enumeration.
    return res.json({ message: genericMessage });
  }

  // Generate reset token
  const resetToken = generateToken();
  const resetTokenHash = hashToken(resetToken);
  const resetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

  // Overwrite any existing reset token so only one is active at a time.
  // Store only a hashed requester IP (never the raw address) per docs/privacy.md.
  await User.findByIdAndUpdate(user._id, {
    $set: {
      resetToken: resetTokenHash,
      resetExpires,
      resetRequestIp: hashIp(req.ip),
    },
  });

  // Send reset email asynchronously so latency is identical for known/unknown accounts.
  const baseUrl = getAppUrl();
  const resetLink = `${baseUrl}/reset-password#token=${resetToken}`;

  try {
    const { html, text, subject } = await renderEmailTemplate('passwordReset', {
      locale: user.emailLocale,
      resetLink,
      expiresInMinutes: 60,
    });
    dispatchEmail({ to: normalizedEmail, subject, html, text }, 'password_reset');
  } catch (err) {
    logger.warn('[UserController] Failed to render password reset email', { error: err.message, email: maskEmail(normalizedEmail) });
  }

  await logAudit({
    schoolId: user.schoolId || 'system',
    action: 'password_reset_requested',
    performedBy: user._id.toString(),
    targetId: user._id.toString(),
    targetType: 'user',
    details: { email: normalizedEmail, ip: hashIp(req.ip) },
    result: 'success',
    ipAddress: hashIp(req.ip),
    userAgent: req.headers?.['user-agent'],
  });

  return res.json({ message: genericMessage });
}

async function resetPassword(req, res) {
  const { token, password } = req.body;

  if (!token || !password) {
    return res.status(400).json({
      error: 'token and password are required.',
      code: 'VALIDATION_ERROR',
    });
  }

  const earlyPolicy = validatePasswordPolicy(password);
  if (!earlyPolicy.valid) {
    return res.status(400).json({ error: earlyPolicy.message, code: earlyPolicy.code });
  }

  const tokenHash = hashToken(token);
  const user = await User.findOne({
    resetToken: tokenHash,
    resetExpires: { $gt: new Date() },
  });

  if (!user) {
    // Clear any stale reset metadata (including the hashed requester IP) for
    // expired tokens so abandoned requests do not retain it indefinitely.
    await User.updateOne(
      { resetToken: tokenHash, resetExpires: { $lte: new Date() } },
      { $unset: { resetToken: '', resetExpires: '', resetRequestIp: '' } }
    ).catch(() => {});

    return res.status(400).json({
      error: 'Invalid or expired reset token.',
      code: 'INVALID_TOKEN',
    });
  }

  const policy = validatePasswordPolicy(password, { email: user.email });
  if (!policy.valid) {
    return res.status(400).json({ error: policy.message, code: policy.code });
  }
  if (await bcrypt.compare(password, user.passwordHash)) {
    return res.status(400).json({
      error: 'New password must be different from your previous password.',
      code: 'PASSWORD_REUSED',
    });
  }

  const passwordHash = await bcrypt.hash(password, 12);

  await User.findByIdAndUpdate(user._id, {
    $set: { passwordHash },
    $unset: { resetToken: '', resetExpires: '', resetRequestIp: '' },
  });

  // Revoke all existing sessions after a password reset.
  await revokeUserSessions(user._id);

  // A password reset is typically performed because the account is compromised:
  // every pre-existing session and refresh token must be revoked.
  await revokeAllUserSessions(user._id.toString());

  await logAudit({
    schoolId: user.schoolId || 'system',
    action: 'password_reset',
    performedBy: user._id.toString(),
    targetId: user._id.toString(),
    targetType: 'user',
    details: { email: user.email },
    result: 'success',
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  return res.json({ message: 'Password reset successfully. You can now log in with your new password.' });
}

module.exports = {
  // Super-admin endpoints
  createUser,
  listUsers,
  getUser,
  updateUser,
  deleteUser,

  // School-owner endpoints
  createSchoolUser,
  listSchoolUsers,
  updateSchoolUser,

  // Password flows
  setPassword,
  requestPasswordReset,
  resetPassword,
};
