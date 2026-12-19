'use strict';

/**
 * #2182 — the daily reconciliation report scheduler called a non-existent
 * generateAllReconciliationReports, so no automatic report was ever written.
 *
 * Covers:
 *  - one run produces one report per active school
 *  - a failure for one school does not stop the others
 *  - the scheduler persists lastRunAt in SystemConfig and skips a run that is
 *    not yet due, even on a fresh process (leader change / restart)
 */

jest.mock('../src/utils/logger', () => {
  const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  logger.child = () => logger;
  return logger;
});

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

const mockSchools = [
  { _id: '000000000000000000000001', schoolId: 'SCH-A', name: 'A', stellarAddress: 'GA' },
  { _id: '000000000000000000000002', schoolId: 'SCH-B', name: 'B', stellarAddress: 'GB' },
  { _id: '000000000000000000000003', schoolId: 'SCH-C', name: 'C', stellarAddress: 'GC' },
];

const mockSchool = { find: jest.fn(), findOne: jest.fn() };
const mockPayment = { find: jest.fn() };
const mockReport = { create: jest.fn() };
const mockSystemConfig = { findOne: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn() };

jest.mock('../src/models/schoolModel', () => mockSchool);
jest.mock('../src/models/paymentModel', () => mockPayment);
jest.mock('../src/models/studentModel', () => ({}));
jest.mock('../src/models/reconciliationReportModel', () => mockReport);
jest.mock('../src/models/reconciliationCursorModel', () => ({}));
jest.mock('../src/models/systemConfigModel', () => mockSystemConfig);
jest.mock('../src/services/consistencyService', () => ({
  checkSchoolConsistency: jest.fn(),
  fetchChainTransactions: jest.fn(async () => []),
}));
jest.mock('../src/cache', () => ({
  // A cached chain total skips the Horizon fetch.
  get: jest.fn(() => ({ chainTotalsByAsset: {}, chainTxCount: 0 })),
  set: jest.fn(),
  del: jest.fn(),
}));

const reconciliationService = require('../src/services/reconciliationService');
const scheduler = require('../src/services/reconciliationReportScheduler');

beforeEach(() => {
  jest.clearAllMocks();
  mockSchool.find.mockImplementation((filter) => {
    const after = filter._id && filter._id.$gt;
    return query(mockSchools.filter((s) => !after || s._id > after));
  });
  mockSchool.findOne.mockImplementation(({ schoolId }) =>
    query(mockSchools.find((s) => s.schoolId === schoolId) || null),
  );
  mockPayment.find.mockReturnValue(query([]));
  mockReport.create.mockImplementation(async (doc) => ({ _id: `r-${doc.schoolId}`, ...doc }));
  mockSystemConfig.findOne.mockReturnValue(query(null));
  mockSystemConfig.updateOne.mockResolvedValue({ acknowledged: true });
});

describe('generateAllReconciliationReports', () => {
  it('is exported as a function', () => {
    expect(typeof reconciliationService.generateAllReconciliationReports).toBe('function');
  });

  it('produces one report per active school', async () => {
    const summary = await reconciliationService.generateAllReconciliationReports();

    expect(mockSchool.find.mock.calls[0][0]).toMatchObject({ isActive: true });
    expect(mockReport.create).toHaveBeenCalledTimes(3);
    expect(mockReport.create.mock.calls.map(([doc]) => doc.schoolId)).toEqual(['SCH-A', 'SCH-B', 'SCH-C']);
    expect(summary).toEqual({ schools: 3, generated: 3, skipped: 0, failed: [] });
  });

  it('isolates a failure to one school', async () => {
    mockReport.create.mockImplementation(async (doc) => {
      if (doc.schoolId === 'SCH-B') throw new Error('write failed');
      return { _id: `r-${doc.schoolId}`, ...doc };
    });

    const summary = await reconciliationService.generateAllReconciliationReports();

    expect(summary.generated).toBe(2);
    expect(summary.failed).toEqual([{ schoolId: 'SCH-B', error: 'write failed' }]);
  });
});

describe('reconciliation report scheduler', () => {
  it('runs when never run before and persists lastRunAt', async () => {
    const ran = await scheduler.runIfDue();

    expect(ran).toBe(true);
    expect(mockReport.create).toHaveBeenCalledTimes(3);
    expect(mockSystemConfig.updateOne).toHaveBeenCalledWith(
      { key: scheduler.LAST_RUN_KEY },
      { $set: { key: scheduler.LAST_RUN_KEY, value: expect.any(String) } },
      { upsert: true },
    );
  });

  it('skips when the persisted lastRunAt is recent', async () => {
    mockSystemConfig.findOne.mockReturnValue(
      query({ key: scheduler.LAST_RUN_KEY, value: new Date().toISOString() }),
    );

    const ran = await scheduler.runIfDue();

    expect(ran).toBe(false);
    expect(mockReport.create).not.toHaveBeenCalled();
  });

  it('runs again when the persisted lastRunAt is older than the interval', async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    mockSystemConfig.findOne.mockReturnValue(query({ key: scheduler.LAST_RUN_KEY, value: old }));

    const ran = await scheduler.runIfDue();

    expect(ran).toBe(true);
  });

  it('does not record success when every school failed', async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    mockSystemConfig.findOne.mockReturnValue(query({ key: scheduler.LAST_RUN_KEY, value: old }));
    mockReport.create.mockRejectedValue(new Error('db down'));

    const ran = await scheduler.runIfDue();

    expect(ran).toBe(false);
    expect(mockSystemConfig.updateOne).not.toHaveBeenCalled();
  });
});
