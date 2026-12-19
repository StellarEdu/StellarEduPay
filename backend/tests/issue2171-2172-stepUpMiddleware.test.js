'use strict';

/**
 * Issues #2171 and #2172: shared step-up re-authentication.
 *
 *  - #2172: step-up no longer depends on the missing services/lockoutService
 *    and services/mfaService. Lockout uses authIpBlockService and fails closed;
 *    TOTP uses mfaController's replay-protected verifier.
 *  - #2171: middleware/stepUpMiddleware exists, issues short-lived step-up
 *    tokens, and answers 401 STEP_UP_REQUIRED without a recent step-up.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-step-up-0123456789';

const bcrypt = require('bcryptjs');

jest.mock('../src/config/redisClient', () => ({
  getRedisClient: () => null,
  isRedisReady: () => false,
}));

const mockFindById = jest.fn();
jest.mock('../src/models/userModel', () => ({
  findById: (...a) => mockFindById(...a),
}));

const mockFindActiveBlock = jest.fn();
const mockRecordAuthFailure = jest.fn();
jest.mock('../src/services/authIpBlockService', () => ({
  findActiveBlock: (...a) => mockFindActiveBlock(...a),
  recordAuthFailure: (...a) => mockRecordAuthFailure(...a),
}));

const mockVerifyUserTotp = jest.fn();
jest.mock('../src/controllers/mfaController', () => ({
  verifyUserTotp: (...a) => mockVerifyUserTotp(...a),
}));

jest.mock('../src/services/auditService', () => ({
  logAudit: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../src/services/adminTotpService', () => ({
  isAdminTotpConfigured: jest.fn(() => false),
  verifyAdminTotp: jest.fn(),
}));

const {
  verifyStepUp,
  checkStepUp,
  requireStepUp,
  issueStepUpToken,
  handleStepUp,
} = require('../src/middleware/stepUpMiddleware');

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);
const USER_ID = '64b7f0c2a1b2c3d4e5f60718';

function dbUser(overrides = {}) {
  return {
    _id: USER_ID,
    email: 'owner@school.test',
    isActive: true,
    passwordHash: PASSWORD_HASH,
    mfaEnabled: false,
    mfaSecret: null,
    ...overrides,
  };
}

function mockUser(user) {
  mockFindById.mockReturnValue({ select: () => Promise.resolve(user) });
}

function makeReq({ body = {}, headers = {}, user } = {}) {
  return {
    ip: '203.0.113.7',
    params: {},
    body,
    headers,
    user: user === undefined ? { userId: USER_ID, sid: 'sid-1', roles: ['owner'], schoolId: 'SCH-1' } : user,
  };
}

function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFindActiveBlock.mockResolvedValue(null);
  mockRecordAuthFailure.mockResolvedValue(undefined);
  mockVerifyUserTotp.mockResolvedValue(false);
  mockUser(dbUser());
});

describe('verifyStepUp (#2172)', () => {
  test('correct password and correct TOTP succeeds for an MFA user', async () => {
    const user = dbUser({ mfaEnabled: true, mfaSecret: 'enc-secret' });
    mockUser(user);
    mockVerifyUserTotp.mockResolvedValue(true);

    const result = await verifyStepUp(makeReq(), { password: PASSWORD, mfaCode: '123456' });

    expect(result).toEqual({ ok: true });
    expect(mockVerifyUserTotp).toHaveBeenCalledWith(user, '123456');
    expect(mockRecordAuthFailure).not.toHaveBeenCalled();
  });

  test('wrong TOTP fails and counts towards the lockout', async () => {
    mockUser(dbUser({ mfaEnabled: true, mfaSecret: 'enc-secret' }));
    mockVerifyUserTotp.mockResolvedValue(false);

    const result = await verifyStepUp(makeReq(), { password: PASSWORD, mfaCode: '000000' });

    expect(result).toMatchObject({ ok: false, reason: 'invalid_mfa_code', status: 401 });
    expect(mockRecordAuthFailure).toHaveBeenCalledTimes(1);
  });

  test('wrong password fails and counts towards the lockout', async () => {
    const result = await verifyStepUp(makeReq(), { password: 'nope' });
    expect(result).toMatchObject({ ok: false, reason: 'invalid_password', status: 401 });
    expect(mockRecordAuthFailure).toHaveBeenCalledWith({ ip: '203.0.113.7', token: `step-up:${USER_ID}` });
  });

  test('locks out after repeated failures, even with the right password afterwards', async () => {
    let failures = 0;
    mockRecordAuthFailure.mockImplementation(async () => { failures += 1; });
    mockFindActiveBlock.mockImplementation(async () => (failures >= 5 ? { kind: 'credential' } : null));

    for (let i = 0; i < 5; i++) {
      const r = await verifyStepUp(makeReq(), { password: 'wrong' });
      expect(r.reason).toBe('invalid_password');
    }

    const result = await verifyStepUp(makeReq(), { password: PASSWORD });
    expect(result).toMatchObject({ ok: false, reason: 'locked_out' });
  });

  test('fails closed with 503 when the lockout store is unavailable', async () => {
    mockFindActiveBlock.mockRejectedValue(new Error('store down'));

    const result = await verifyStepUp(makeReq(), { password: PASSWORD });

    expect(result).toMatchObject({ ok: false, reason: 'lockout_unavailable', status: 503 });
  });

  test('fails closed with 503 when a failure cannot be recorded', async () => {
    mockRecordAuthFailure.mockRejectedValue(new Error('store down'));

    const result = await verifyStepUp(makeReq(), { password: 'wrong' });

    expect(result).toMatchObject({ ok: false, reason: 'lockout_unavailable', status: 503 });
  });

  test('MFA user without a code is refused', async () => {
    mockUser(dbUser({ mfaEnabled: true, mfaSecret: 'enc-secret' }));
    const result = await verifyStepUp(makeReq(), { password: PASSWORD });
    expect(result).toMatchObject({ ok: false, reason: 'missing_mfa_code' });
  });
});

describe('checkStepUp / requireStepUp (#2171)', () => {
  test('no step-up proof returns 401 STEP_UP_REQUIRED', async () => {
    const denied = await checkStepUp(makeReq());
    expect(denied.status).toBe(401);
    expect(denied.body.code).toBe('STEP_UP_REQUIRED');
  });

  test('a fresh X-Step-Up token for the same user and session is accepted', async () => {
    const issuingReq = makeReq();
    const { stepUpToken } = issueStepUpToken(issuingReq);

    const denied = await checkStepUp(makeReq({ headers: { 'x-step-up': stepUpToken } }));
    expect(denied).toBeNull();
  });

  test('a step-up token from another session is rejected', async () => {
    const { stepUpToken } = issueStepUpToken(makeReq());
    const otherSession = makeReq({
      headers: { 'x-step-up': stepUpToken },
      user: { userId: USER_ID, sid: 'sid-2', roles: ['owner'] },
    });

    const denied = await checkStepUp(otherSession);
    expect(denied.body.code).toBe('STEP_UP_REQUIRED');
  });

  test('a step-up token older than maxAgeSeconds is rejected', async () => {
    const { stepUpToken } = issueStepUpToken(makeReq());
    const realNow = Date.now;
    Date.now = () => realNow() + 301 * 1000;
    try {
      const denied = await checkStepUp(makeReq({ headers: { 'x-step-up': stepUpToken } }));
      expect(denied.body.code).toBe('STEP_UP_REQUIRED');
    } finally {
      Date.now = realNow;
    }
  });

  test('an access-token-shaped value is not accepted as a step-up token', async () => {
    const tokenService = require('../src/services/tokenService');
    const { token } = tokenService.sign({ userId: USER_ID }, { sid: 'sid-1' });

    const denied = await checkStepUp(makeReq({ headers: { 'x-step-up': token } }));
    expect(denied.body.code).toBe('STEP_UP_REQUIRED');
  });

  test('inline confirmPassword in the body is still accepted', async () => {
    const denied = await checkStepUp(makeReq({ body: { confirmPassword: PASSWORD } }));
    expect(denied).toBeNull();
  });

  test('requireStepUp() middleware calls next() only after a step-up', async () => {
    const mw = requireStepUp();
    const next = jest.fn();

    const res = mockRes();
    await mw(makeReq(), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'STEP_UP_REQUIRED' }));

    const { stepUpToken } = issueStepUpToken(makeReq());
    await mw(makeReq({ headers: { 'x-step-up': stepUpToken } }), mockRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('lockout store down surfaces as 503 STEP_UP_UNAVAILABLE', async () => {
    mockFindActiveBlock.mockRejectedValue(new Error('store down'));
    const denied = await checkStepUp(makeReq({ body: { confirmPassword: PASSWORD } }));
    expect(denied.status).toBe(503);
    expect(denied.body.code).toBe('STEP_UP_UNAVAILABLE');
  });
});

describe('POST /api/auth/step-up handler (#2171)', () => {
  test('returns a step-up token for the right password', async () => {
    const res = mockRes();
    await handleStepUp(makeReq({ body: { password: PASSWORD } }), res, jest.fn());
    const payload = res.json.mock.calls[0][0];
    expect(typeof payload.stepUpToken).toBe('string');
    expect(payload.expiresIn).toBe(300);
  });

  test('returns 401 STEP_UP_FAILED for the wrong password', async () => {
    const res = mockRes();
    await handleStepUp(makeReq({ body: { password: 'wrong' } }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'STEP_UP_FAILED' }));
  });
});
