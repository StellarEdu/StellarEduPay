'use strict';

/**
 * Issue #2170: requirePayContext guards POST /api/anchor/initiate.
 *
 *  - no pay context            → 401, no outbound anchor call
 *  - wrong student for context → 403, no outbound anchor call
 *  - valid context             → 201, deposit created for the context's student
 */

const express = require('express');
const request = require('supertest');

const mockResolvePayLink = jest.fn();
jest.mock('../src/services/payLinkService', () => ({
  resolvePayLink: (...a) => mockResolvePayLink(...a),
}));

const mockVerifyParentToken = jest.fn();
const mockVerifyParentSession = jest.fn();
jest.mock('../src/services/parentPortalService', () => ({
  verifyParentToken: (...a) => mockVerifyParentToken(...a),
  verifyParentSession: (...a) => mockVerifyParentSession(...a),
  PARENT_SESSION_COOKIE: 'parent_session',
}));

const mockInitiateAnchorDeposit = jest.fn();
jest.mock('../src/services/anchorService', () => ({
  initiateAnchorDeposit: (...a) => mockInitiateAnchorDeposit(...a),
  fetchAnchorTxStatus: jest.fn(),
  resolveAnchorConfig: jest.fn(),
  listAnchorsForSchool: jest.fn(),
  discoverAnchorEndpoints: jest.fn(),
  getCachedSep10Jwt: jest.fn(),
}));

const mockQuery = jest.fn();
jest.mock('../src/config/database', () => ({
  query: (...a) => mockQuery(...a),
}));

const { requirePayContext } = require('../src/middleware/payContext');
const { initiateDeposit } = require('../src/controllers/anchorController');

const SCHOOL = 'SCH-1';

// Mirrors the real route order: resolveSchool → requirePayContext → controller.
// resolveSchool is reduced to "take the school from the header".
const app = express();
app.use(express.json());
app.post(
  '/api/anchor/initiate',
  (req, res, next) => { req.schoolId = req.get('x-school-id'); next(); },
  requirePayContext,
  initiateDeposit
);
app.use((err, req, res, _next) => res.status(500).json({ error: err.message }));

function payLinkError(code) {
  const err = new Error('bad link');
  err.status = 401;
  err.code = code;
  return err;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockResolvePayLink.mockResolvedValue({
    school: { schoolId: SCHOOL },
    student: { studentId: 'STU-1' },
  });
  mockQuery.mockResolvedValue({ rows: [{ id: 'STU-1' }] });
  mockInitiateAnchorDeposit.mockResolvedValue({
    interactiveUrl: 'https://anchor.example.com/interactive/abc',
    anchorTxId: 'anchor-tx-1',
  });
});

describe('requirePayContext on POST /api/anchor/initiate (#2170)', () => {
  test('missing pay context returns 401 and makes no outbound call', async () => {
    const res = await request(app)
      .post('/api/anchor/initiate')
      .set('X-School-ID', SCHOOL)
      .send({ studentId: 'STU-1', anchorId: 'anchor-a' });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('PAY_CONTEXT_REQUIRED');
    expect(mockInitiateAnchorDeposit).not.toHaveBeenCalled();
  });

  test('invalid pay link returns 401 PAY_CONTEXT_INVALID', async () => {
    mockResolvePayLink.mockRejectedValue(payLinkError('PAY_LINK_EXPIRED'));

    const res = await request(app)
      .post('/api/anchor/initiate')
      .set('X-School-ID', SCHOOL)
      .set('X-Pay-Link-Token', 'expired-token')
      .send({ anchorId: 'anchor-a' });

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'PAY_CONTEXT_INVALID', reason: 'PAY_LINK_EXPIRED' });
    expect(mockInitiateAnchorDeposit).not.toHaveBeenCalled();
  });

  test('a pay link for a different student returns 403', async () => {
    const res = await request(app)
      .post('/api/anchor/initiate')
      .set('X-School-ID', SCHOOL)
      .set('X-Pay-Link-Token', 'valid-token')
      .send({ studentId: 'STU-OTHER', anchorId: 'anchor-a' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PAY_CONTEXT_STUDENT_MISMATCH');
    expect(mockInitiateAnchorDeposit).not.toHaveBeenCalled();
  });

  test('a pay link for another school returns 403', async () => {
    const res = await request(app)
      .post('/api/anchor/initiate')
      .set('X-School-ID', 'SCH-OTHER')
      .set('X-Pay-Link-Token', 'valid-token')
      .send({ anchorId: 'anchor-a' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PAY_CONTEXT_SCHOOL_MISMATCH');
    expect(mockInitiateAnchorDeposit).not.toHaveBeenCalled();
  });

  test('a valid pay link returns 201 and uses the bound student', async () => {
    const res = await request(app)
      .post('/api/anchor/initiate')
      .set('X-School-ID', SCHOOL)
      .set('X-Pay-Link-Token', 'valid-token')
      .send({ anchorId: 'anchor-a' });

    expect(res.status).toBe(201);
    expect(res.body.anchorTxId).toBe('anchor-tx-1');
    expect(mockInitiateAnchorDeposit).toHaveBeenCalledWith({
      schoolId: SCHOOL,
      studentId: 'STU-1',
      anchorId: 'anchor-a',
    });
  });

  test('a parent token linked to the student returns 201', async () => {
    mockVerifyParentToken.mockResolvedValue({ schoolId: SCHOOL, studentIds: ['STU-1', 'STU-2'] });
    mockQuery.mockResolvedValue({ rows: [{ id: 'STU-2' }] });

    const res = await request(app)
      .post('/api/anchor/initiate')
      .set('X-School-ID', SCHOOL)
      .set('X-Parent-Token', 'parent-token')
      .send({ studentId: 'STU-2', anchorId: 'anchor-a' });

    expect(res.status).toBe(201);
    expect(mockInitiateAnchorDeposit).toHaveBeenCalledWith(expect.objectContaining({ studentId: 'STU-2' }));
  });

  test('a parent token not linked to the student returns 403', async () => {
    mockVerifyParentToken.mockResolvedValue({ schoolId: SCHOOL, studentIds: ['STU-1'] });

    const res = await request(app)
      .post('/api/anchor/initiate')
      .set('X-School-ID', SCHOOL)
      .set('X-Parent-Token', 'parent-token')
      .send({ studentId: 'STU-9', anchorId: 'anchor-a' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PAY_CONTEXT_STUDENT_MISMATCH');
    expect(mockInitiateAnchorDeposit).not.toHaveBeenCalled();
  });

  test('presenting both a pay link and a parent token returns 400', async () => {
    const res = await request(app)
      .post('/api/anchor/initiate')
      .set('X-School-ID', SCHOOL)
      .set('X-Pay-Link-Token', 'valid-token')
      .set('X-Parent-Token', 'parent-token')
      .send({ anchorId: 'anchor-a' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('PAY_CONTEXT_AMBIGUOUS');
    expect(mockInitiateAnchorDeposit).not.toHaveBeenCalled();
  });
});
