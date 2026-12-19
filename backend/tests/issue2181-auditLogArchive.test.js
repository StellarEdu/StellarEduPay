'use strict';

/**
 * #2181 — the audit-log cleanup timer called a non-existent
 * auditService.archiveAuditLogs. The TypeError thrown inside the timer was an
 * uncaughtException, so the leader exited every 10 minutes.
 *
 * Covers:
 *  - archiveAuditLogs flags whole per-school chain segments older than the
 *    cut-off as archived (never deletes) and records the boundary hash
 *  - a failure for one school does not stop the others
 *  - one scheduler tick archives, and a failing run never escapes the timer
 */

jest.mock('../src/utils/logger', () => {
  const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  logger.child = () => logger;
  return logger;
});

/** Chainable query stub resolving to `result`. */
function query(result) {
  const q = {
    sort: jest.fn(() => q),
    limit: jest.fn(() => q),
    select: jest.fn(() => q),
    lean: jest.fn(() => q),
    bypassTenantScope: jest.fn(() => q),
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  };
  return q;
}

const mockAuditLog = {
  distinct: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  updateMany: jest.fn(),
  deleteMany: jest.fn(),
};
const mockSystemConfig = { updateOne: jest.fn() };

jest.mock('../src/models/auditLogModel', () => mockAuditLog);
jest.mock('../src/models/systemConfigModel', () => mockSystemConfig);

const auditService = require('../src/services/auditService');

beforeEach(() => {
  jest.clearAllMocks();
  mockSystemConfig.updateOne.mockResolvedValue({ acknowledged: true });
});

describe('archiveAuditLogs', () => {
  it('is exported as a function', () => {
    expect(typeof auditService.archiveAuditLogs).toBe('function');
  });

  it('rejects a non-positive retention period', async () => {
    await expect(auditService.archiveAuditLogs(0)).rejects.toThrow(TypeError);
    await expect(auditService.archiveAuditLogs('abc')).rejects.toThrow(TypeError);
  });

  it('archives the whole segment up to the boundary and records the boundary hash', async () => {
    mockAuditLog.distinct.mockReturnValue(query(['SCH-A']));
    mockAuditLog.findOne.mockReturnValue(query({ seq: 3, entryHash: 'hash-3' }));
    mockAuditLog.find.mockReturnValue(query([{ _id: 'a1' }, { _id: 'a2' }, { _id: 'a3' }]));
    mockAuditLog.updateMany.mockResolvedValue({ modifiedCount: 3 });

    const result = await auditService.archiveAuditLogs(730);

    expect(result).toMatchObject({ archived: 3, schools: 1, failed: 0 });

    // Only flags entries; never deletes them.
    expect(mockAuditLog.deleteMany).not.toHaveBeenCalled();
    expect(mockAuditLog.updateMany).toHaveBeenCalledWith(
      { schoolId: 'SCH-A', _id: { $in: ['a1', 'a2', 'a3'] } },
      { $set: { archived: true } },
    );

    // The batch is selected by seq so the archived part stays contiguous.
    const findFilter = mockAuditLog.find.mock.calls[0][0];
    expect(findFilter).toMatchObject({ schoolId: 'SCH-A', seq: { $lte: 3 } });

    // The cut-off is retentionDays in the past.
    const distinctFilter = mockAuditLog.distinct.mock.calls[0][1];
    const ageMs = Date.now() - distinctFilter.createdAt.$lt.getTime();
    expect(Math.round(ageMs / 86400000)).toBe(730);

    expect(mockSystemConfig.updateOne).toHaveBeenCalledWith(
      { key: 'audit:archive_boundary:SCH-A' },
      expect.objectContaining({
        $set: expect.objectContaining({
          value: expect.objectContaining({ seq: 3, entryHash: 'hash-3' }),
        }),
      }),
      { upsert: true },
    );
  });

  it('isolates a failure to one school', async () => {
    mockAuditLog.distinct.mockReturnValue(query(['SCH-BAD', 'SCH-OK']));
    mockAuditLog.findOne.mockImplementation((filter) => {
      if (filter.schoolId === 'SCH-BAD') throw new Error('boom');
      return query({ seq: 1, entryHash: 'h1' });
    });
    mockAuditLog.find.mockReturnValue(query([{ _id: 'x' }]));
    mockAuditLog.updateMany.mockResolvedValue({ modifiedCount: 1 });

    const result = await auditService.archiveAuditLogs(30);

    expect(result).toMatchObject({ archived: 1, schools: 1, failed: 1 });
  });

  it('does nothing when no entry is past the cut-off', async () => {
    mockAuditLog.distinct.mockReturnValue(query([]));

    const result = await auditService.archiveAuditLogs(730);

    expect(result).toMatchObject({ archived: 0, schools: 0, failed: 0 });
    expect(mockAuditLog.updateMany).not.toHaveBeenCalled();
  });
});

describe('audit log cleanup scheduler', () => {
  const cleanup = require('../src/services/auditLogCleanupService');

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    cleanup.stopAuditLogCleanupScheduler();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('one tick runs the archive', async () => {
    const auditSvc = require('../src/services/auditService');
    const spy = jest.spyOn(auditSvc, 'archiveAuditLogs').mockResolvedValue({ archived: 2 });

    cleanup.startAuditLogCleanupScheduler();
    await jest.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(cleanup.resolveRetentionDays());
  });

  it('a failing run does not reach uncaughtException or reject', async () => {
    const auditSvc = require('../src/services/auditService');
    jest.spyOn(auditSvc, 'archiveAuditLogs').mockRejectedValue(new Error('db down'));
    const onUncaught = jest.fn();
    const onUnhandled = jest.fn();
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);

    try {
      cleanup.startAuditLogCleanupScheduler();
      await jest.advanceTimersByTimeAsync(10 * 60 * 1000);
      await expect(cleanup.runAuditLogCleanup()).resolves.toBeNull();
    } finally {
      process.removeListener('uncaughtException', onUncaught);
      process.removeListener('unhandledRejection', onUnhandled);
    }

    expect(onUncaught).not.toHaveBeenCalled();
    expect(onUnhandled).not.toHaveBeenCalled();
  });

  it('a synchronous throw from the job is caught too', async () => {
    const auditSvc = require('../src/services/auditService');
    jest.spyOn(auditSvc, 'archiveAuditLogs').mockImplementation(() => {
      throw new TypeError('not a function');
    });

    await expect(cleanup.runAuditLogCleanup()).resolves.toBeNull();
  });
});
