'use strict';

/**
 * Issue #2169: webhookEndpointRoutes imported resolveSchool from a module that
 * does not exist, so the router could not load and the app could not boot. It
 * also authenticated every request twice.
 *
 *  - the router loads and GET /api/webhook-endpoints without a token is 401
 *    (not 500 from a require error, not 404 from an unmounted router);
 *  - each request runs authentication exactly once.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-webhook-routes-0123';

const express = require('express');
const request = require('supertest');

const CONTROLLER_MOCK = () => {
  const ok = (req, res) => res.status(200).json({ ok: true });
  return {
    createEndpoint: jest.fn(ok),
    listEndpoints: jest.fn(ok),
    getEndpoint: jest.fn(ok),
    updateEndpoint: jest.fn(ok),
    deleteEndpoint: jest.fn(ok),
    rotateSecret: jest.fn(ok),
    sendTestEvent: jest.fn(ok),
  };
};

describe('GET /api/webhook-endpoints without a token (#2169)', () => {
  let app;

  beforeAll(() => {
    jest.isolateModules(() => {
      jest.doMock('../src/config/redisClient', () => ({
        getRedisClient: () => null,
        isRedisReady: () => false,
      }));
      jest.doMock('../src/services/authIpBlockService', () => ({
        findActiveBlock: jest.fn().mockResolvedValue(null),
        recordAuthFailure: jest.fn().mockResolvedValue(undefined),
        BLOCK_TTL: 900,
      }));
      jest.doMock('../src/services/auditService', () => ({
        logAudit: jest.fn().mockResolvedValue(undefined),
      }));
      jest.doMock('../src/services/alertService', () => ({
        sendAdminAlert: jest.fn().mockResolvedValue(undefined),
      }));
      jest.doMock('../src/controllers/webhookEndpointsController', CONTROLLER_MOCK);

      const router = require('../src/routes/webhookEndpointRoutes');
      app = express();
      app.use(express.json());
      app.use('/api/webhook-endpoints', router);
    });
  });

  test('returns 401, not 500 or 404', async () => {
    const res = await request(app).get('/api/webhook-endpoints');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('MISSING_AUTH_TOKEN');
  });

  test('returns 401 even without a school header (auth runs before resolveSchool)', async () => {
    const res = await request(app).post('/api/webhook-endpoints/abc/rotate-secret').send({});
    expect(res.status).toBe(401);
  });
});

describe('webhook endpoint routes authenticate once per request (#2169)', () => {
  let app;
  let authCalls;

  beforeAll(() => {
    jest.isolateModules(() => {
      authCalls = 0;
      jest.doMock('../src/middleware/auth', () => ({
        requireSchoolAuth: () => (req, res, next) => {
          authCalls += 1;
          req.user = { userId: 'u1', roles: ['owner'], schoolId: 'SCH-1' };
          next();
        },
      }));
      jest.doMock('../src/middleware/schoolContext', () => ({
        resolveSchool: (req, res, next) => { req.schoolId = 'SCH-1'; next(); },
      }));
      jest.doMock('../src/middleware/auditContext', () => ({
        auditContext: (req, res, next) => next(),
      }));
      jest.doMock('../src/middleware/stepUpMiddleware', () => ({
        requireStepUp: () => (req, res, next) => next(),
      }));
      jest.doMock('../src/controllers/webhookEndpointsController', CONTROLLER_MOCK);

      const router = require('../src/routes/webhookEndpointRoutes');
      app = express();
      app.use(express.json());
      app.use('/api/webhook-endpoints', router);
    });
  });

  beforeEach(() => { authCalls = 0; });

  test.each([
    ['get', '/api/webhook-endpoints'],
    ['get', '/api/webhook-endpoints/abc'],
    ['post', '/api/webhook-endpoints'],
    ['put', '/api/webhook-endpoints/abc'],
    ['delete', '/api/webhook-endpoints/abc'],
    ['post', '/api/webhook-endpoints/abc/rotate-secret'],
    ['post', '/api/webhook-endpoints/abc/test'],
  ])('%s %s runs auth once', async (method, path) => {
    const res = await request(app)[method](path).send({});
    expect(res.status).toBe(200);
    expect(authCalls).toBe(1);
  });
});
