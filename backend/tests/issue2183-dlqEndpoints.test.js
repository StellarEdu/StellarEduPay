'use strict';

/**
 * #2183 — the DLQ admin endpoints returned 500 because paymentAdminController
 * called getDeadLetterQueue / getRetryQueueStatus, which retryQueueSetup did
 * not export.
 *
 * Covers, under both the BullMQ and the MongoDB retry backends:
 *  - GET  /dlq           → 200 with the caller's school's jobs only
 *  - GET  /dlq/admin     → 200 with every school's jobs
 *  - POST /dlq/:id/retry → re-enqueues the entry; 404 for another school's
 *  - GET  /queue/:jobId  → 200 with the retry-queue status
 */

jest.mock('../src/utils/logger', () => {
  const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  logger.child = () => logger;
  return logger;
});

jest.mock('../src/config/redisClient', () => ({
  getRedisClient: jest.fn(),
  isRedisReady: jest.fn(() => false),
}));

jest.mock('../src/cache', () => ({ get: jest.fn(), set: jest.fn(), del: jest.fn() }));

const mockSetup = {
  getRetryBackend: jest.fn(),
  getDeadLetterQueue: jest.fn(),
  getRetryQueueStatus: jest.fn(),
  requeueDeadLetterJob: jest.fn(),
};

jest.mock('../src/config/retryQueueSetup', () => {
  const actual = jest.requireActual('../src/config/retryQueueSetup');
  return {
    // Keep the real ownership lookup; stub everything that touches Redis.
    getDeadLetterJobSchoolId: actual.getDeadLetterJobSchoolId,
    getRetryBackend: (...a) => mockSetup.getRetryBackend(...a),
    getDeadLetterQueue: (...a) => mockSetup.getDeadLetterQueue(...a),
    getRetryQueueStatus: (...a) => mockSetup.getRetryQueueStatus(...a),
    requeueDeadLetterJob: (...a) => mockSetup.requeueDeadLetterJob(...a),
  };
});

const mockRetryService = {
  listDeadLetters: jest.fn(),
  getPendingVerification: jest.fn(),
  redriveDeadLetter: jest.fn(),
};
jest.mock('../src/services/retryService', () => mockRetryService);

const express = require('express');
const request = require('supertest');
const {
  getDeadLetterJobs,
  retryDeadLetterJob,
  getQueueJobStatus,
} = require('../src/controllers/paymentAdminController');

function buildApp() {
  const app = express();
  app.use(express.json());
  // School routes: the caller's school comes from a header in this harness.
  const school = (req, res, next) => { req.schoolId = req.get('x-school-id'); next(); };
  const admin = (req, res, next) => { req.admin = { id: 'super' }; next(); };
  app.get('/dlq', school, getDeadLetterJobs);
  app.get('/dlq/admin', admin, getDeadLetterJobs);
  app.post('/dlq/:id/retry', school, retryDeadLetterJob);
  app.post('/dlq/admin/:id/retry', admin, retryDeadLetterJob);
  app.get('/queue/:jobId', school, getQueueJobStatus);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
  return app;
}

beforeEach(() => jest.clearAllMocks());

describe('BullMQ backend', () => {
  // Shape written by transactionRetryQueue.moveToDeadLetterQueue: the school
  // id lives on the original job's data.
  const dlqJobs = [
    {
      id: '1',
      name: 'dead-letter',
      data: { originalJobId: 'tx-aaa', transactionHash: 'aaa', error: 'boom-a', originalJobData: { transactionHash: 'aaa', schoolId: 'SCH-A' } },
      remove: jest.fn(),
    },
    {
      id: '2',
      name: 'dead-letter',
      data: { originalJobId: 'tx-bbb', transactionHash: 'bbb', error: 'boom-b', originalJobData: { transactionHash: 'bbb', schoolId: 'SCH-B' } },
      remove: jest.fn(),
    },
  ];

  let queue;
  beforeEach(() => {
    mockSetup.getRetryBackend.mockReturnValue('bullmq');
    queue = {
      getJobs: jest.fn(async (states, start) => (start === 0 ? dlqJobs : [])),
      getJob: jest.fn(async (id) => dlqJobs.find((j) => j.id === id) || null),
    };
    mockSetup.getDeadLetterQueue.mockReturnValue(queue);
    mockSetup.requeueDeadLetterJob.mockResolvedValue({ jobId: 'tx-aaa', status: 'retried' });
  });

  it('GET /dlq returns 200 with only the caller school jobs', async () => {
    const res = await request(buildApp()).get('/dlq').set('x-school-id', 'SCH-A');

    expect(res.status).toBe(200);
    expect(res.body.jobs.map((j) => j.id)).toEqual(['1']);
    expect(res.body.total).toBe(1);
    expect(res.body.jobs[0].failedReason).toBe('boom-a');
    // Dead-letter entries sit in the waiting state, not failed.
    expect(queue.getJobs.mock.calls[0][0]).toEqual(expect.arrayContaining(['waiting', 'failed']));
  });

  it('GET /dlq/admin returns 200 with every school job', async () => {
    const res = await request(buildApp()).get('/dlq/admin');

    expect(res.status).toBe(200);
    expect(res.body.jobs.map((j) => j.id)).toEqual(['1', '2']);
  });

  it('GET /dlq returns 200 with an empty list when the queue is not initialized', async () => {
    mockSetup.getDeadLetterQueue.mockReturnValue(null);

    const res = await request(buildApp()).get('/dlq').set('x-school-id', 'SCH-A');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ jobs: [], total: 0 });
  });

  it('honours the requested page size', async () => {
    const res = await request(buildApp()).get('/dlq/admin?start=0&end=0');

    expect(res.status).toBe(200);
    expect(res.body.jobs).toHaveLength(1);
  });

  it('POST /dlq/:id/retry re-enqueues the caller school job', async () => {
    const res = await request(buildApp()).post('/dlq/1/retry').set('x-school-id', 'SCH-A');

    expect(res.status).toBe(200);
    expect(mockSetup.requeueDeadLetterJob).toHaveBeenCalledWith(dlqJobs[0]);
    expect(res.body).toMatchObject({ jobId: '1', retryJobId: 'tx-aaa', status: 'retried' });
  });

  it('POST /dlq/:id/retry returns 404 for another school job', async () => {
    const res = await request(buildApp()).post('/dlq/2/retry').set('x-school-id', 'SCH-A');

    expect(res.status).toBe(404);
    expect(mockSetup.requeueDeadLetterJob).not.toHaveBeenCalled();
  });

  it('POST /dlq/admin/:id/retry lets a super-admin retry any job', async () => {
    const res = await request(buildApp()).post('/dlq/admin/2/retry');

    expect(res.status).toBe(200);
    expect(mockSetup.requeueDeadLetterJob).toHaveBeenCalledWith(dlqJobs[1]);
  });

  it('POST /dlq/:id/retry returns 503 when the queue is unavailable', async () => {
    mockSetup.getDeadLetterQueue.mockReturnValue(null);

    const res = await request(buildApp()).post('/dlq/1/retry').set('x-school-id', 'SCH-A');

    expect(res.status).toBe(503);
  });

  it('GET /queue/:jobId returns 200 with the queue status', async () => {
    mockSetup.getRetryQueueStatus.mockResolvedValue({ available: true, backend: 'bullmq', status: 'ok' });

    const res = await request(buildApp()).get('/queue/x').set('x-school-id', 'SCH-A');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, backend: 'bullmq' });
  });
});

describe('MongoDB backend', () => {
  const docA = { _id: '64b000000000000000000001', schoolId: 'SCH-A', txHash: 'aaa', status: 'dead_letter', attempts: 5, lastError: 'boom-a' };
  const docB = { _id: '64b000000000000000000002', schoolId: 'SCH-B', txHash: 'bbb', status: 'dead_letter', attempts: 5, lastError: 'boom-b' };

  beforeEach(() => {
    mockSetup.getRetryBackend.mockReturnValue('mongodb');
    mockSetup.getDeadLetterQueue.mockReturnValue(null);
    mockRetryService.listDeadLetters.mockImplementation(async ({ schoolId, limit, skip }) => {
      const items = [docA, docB].filter((d) => !schoolId || d.schoolId === schoolId);
      return { items, total: items.length, limit, skip };
    });
    mockRetryService.getPendingVerification.mockImplementation(async (id) =>
      [docA, docB].find((d) => d._id === id) || null,
    );
    mockRetryService.redriveDeadLetter.mockImplementation(async (id) => ({ _id: id, status: 'pending' }));
  });

  it('GET /dlq returns 200 with the caller school dead letters', async () => {
    const res = await request(buildApp()).get('/dlq').set('x-school-id', 'SCH-A');

    expect(res.status).toBe(200);
    expect(mockRetryService.listDeadLetters).toHaveBeenCalledWith(expect.objectContaining({ schoolId: 'SCH-A' }));
    expect(res.body.jobs).toEqual([
      expect.objectContaining({ id: docA._id, failedReason: 'boom-a', data: expect.objectContaining({ txHash: 'aaa' }) }),
    ]);
    expect(res.body.backend).toBe('mongodb');
  });

  it('GET /dlq/admin returns 200 with every school dead letter', async () => {
    const res = await request(buildApp()).get('/dlq/admin');

    expect(res.status).toBe(200);
    expect(mockRetryService.listDeadLetters).toHaveBeenCalledWith(expect.objectContaining({ schoolId: null }));
    expect(res.body.total).toBe(2);
  });

  it('POST /dlq/:id/retry re-drives the caller school entry', async () => {
    const res = await request(buildApp()).post(`/dlq/${docA._id}/retry`).set('x-school-id', 'SCH-A');

    expect(res.status).toBe(200);
    expect(mockRetryService.redriveDeadLetter).toHaveBeenCalledWith(docA._id);
  });

  it('POST /dlq/:id/retry returns 404 for another school entry', async () => {
    const res = await request(buildApp()).post(`/dlq/${docB._id}/retry`).set('x-school-id', 'SCH-A');

    expect(res.status).toBe(404);
    expect(mockRetryService.redriveDeadLetter).not.toHaveBeenCalled();
  });

  it('POST /dlq/:id/retry returns 404 for a malformed id', async () => {
    const res = await request(buildApp()).post('/dlq/not-an-id/retry').set('x-school-id', 'SCH-A');

    expect(res.status).toBe(404);
  });

  it('GET /queue/:jobId returns 200 with the queue status', async () => {
    mockSetup.getRetryQueueStatus.mockResolvedValue({ available: true, backend: 'mongodb', status: 'ok' });

    const res = await request(buildApp()).get('/queue/x').set('x-school-id', 'SCH-A');

    expect(res.status).toBe(200);
    expect(res.body.backend).toBe('mongodb');
  });
});

describe('retryQueueSetup DLQ helpers', () => {
  const actual = jest.requireActual('../src/config/retryQueueSetup');

  it('exports the functions the controller needs', () => {
    expect(typeof actual.getDeadLetterQueue).toBe('function');
    expect(typeof actual.getRetryQueueStatus).toBe('function');
    expect(typeof actual.requeueDeadLetterJob).toBe('function');
  });

  it('getDeadLetterQueue returns null under the MongoDB backend', () => {
    const prev = process.env.REDIS_HOST;
    delete process.env.REDIS_HOST;
    try {
      expect(actual.getDeadLetterQueue()).toBeNull();
    } finally {
      if (prev !== undefined) process.env.REDIS_HOST = prev;
    }
  });

  it('getRetryQueueStatus reports the MongoDB backend as available', async () => {
    const prev = process.env.REDIS_HOST;
    delete process.env.REDIS_HOST;
    try {
      await expect(actual.getRetryQueueStatus()).resolves.toMatchObject({ available: true, backend: 'mongodb' });
    } finally {
      if (prev !== undefined) process.env.REDIS_HOST = prev;
    }
  });

  it('getDeadLetterJobSchoolId finds the school on the original job data', () => {
    expect(actual.getDeadLetterJobSchoolId({ data: { originalJobData: { schoolId: 'SCH-A' } } })).toBe('SCH-A');
    expect(actual.getDeadLetterJobSchoolId({ data: { schoolId: 'SCH-B' } })).toBe('SCH-B');
    expect(actual.getDeadLetterJobSchoolId({ data: {} })).toBeNull();
  });
});
