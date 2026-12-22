'use strict';

/**
 * Tests for issue #1805 — students are identified through Stellar muxed
 * accounts (CAP-27 / SEP-23): a 64-bit ID encoded in the M… destination.
 * Memo matching remains as the fallback.
 */

process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost/test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-1234567890abcdef';

jest.mock('@stellar/stellar-sdk', () => ({
  StrKey: {
    isValidEd25519PublicKey: jest.fn((a) => typeof a === 'string' && a.startsWith('G')),
    decodeEd25519PublicKey: jest.fn(() => Buffer.alloc(32, 7)),
    encodeEd25519PublicKey: jest.fn(() => 'GSCHOOLWALLET'),
    encodeMed25519PublicKey: jest.fn((buf) => `M${buf.readBigUInt64BE(32).toString()}`),
    decodeMed25519PublicKey: jest.fn((address) => {
      const buf = Buffer.alloc(40);
      buf.writeBigUInt64BE(BigInt(address.slice(1)), 32);
      return buf;
    }),
  },
  Operation: {},
  Networks: {
    TESTNET: 'Test SDF Network ; September 2015',
    PUBLIC: 'Public Global Stellar Network ; September 2015',
  },
}), { virtual: true });

// ── paymentIngestion mocks ───────────────────────────────────────────────────
const mockSession = {
  withTransaction: jest.fn(async (fn) => fn()),
  endSession: jest.fn().mockResolvedValue(undefined),
};

const backendMongoose = require('../backend/node_modules/mongoose');
jest.spyOn(backendMongoose, 'startSession').mockImplementation(async () => mockSession);

const mockStudents = {
  byId: {},
  byMuxed: {},
};

const mockStudentModel = {
  findOne: jest.fn(async (query) => {
    if (query && query.muxedId) return mockStudents.byMuxed[query.muxedId] || null;
    if (query && query.studentId) return mockStudents.byId[query.studentId] || null;
    return null;
  }),
  find: jest.fn(() => ({ limit: jest.fn().mockResolvedValue([]) })),
  updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
};

jest.mock('../backend/src/models/studentModel', () => mockStudentModel);

jest.mock('../backend/src/models/paymentModel', () => ({
  find: jest.fn(() => ({ sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }) })),
  findOne: jest.fn((query) => ({
    session: jest.fn().mockResolvedValue(null),
    lean: jest.fn().mockResolvedValue(null),
    then: (resolve) => Promise.resolve(null).then(resolve),
  })),
  create: jest.fn().mockResolvedValue({}),
  aggregate: jest.fn().mockResolvedValue([]),
  countDocuments: jest.fn().mockResolvedValue(0),
}));

jest.mock('../backend/src/models/paymentIntentModel', () => ({
  findOne: jest.fn().mockResolvedValue(null),
  findOneAndUpdate: jest.fn().mockResolvedValue({}),
  create: jest.fn().mockResolvedValue({}),
}));

const mockSavePayment = jest.fn(async (payload) => ({ ...payload }));
jest.mock('../backend/src/services/transactionService', () => ({
  savePayment: (...args) => mockSavePayment(...args),
  recordPayment: jest.fn(),
  startPolling: jest.fn(),
  stopPolling: jest.fn(),
}));

const mockUpdateStudentBalance = jest.fn(async () => ({ studentId: 'UPDATED' }));
jest.mock('../backend/src/utils/studentBalanceUpdater', () => ({
  updateStudentBalance: (...args) => mockUpdateStudentBalance(...args),
}));

const lockState = { active: 0 };
jest.mock('../backend/src/services/distributedLock', () => ({
  studentBalanceLockKey: (schoolId, studentId) => `lock:${schoolId}:${studentId}`,
  acquire: jest.fn(async (key) => {
    lockState.active += 1;
    return { token: `tok-${key}` };
  }),
  release: jest.fn(async () => {
    lockState.active -= 1;
  }),
}));

jest.mock('../backend/src/services/feeQuoteService', () => ({
  resolvePaymentCredit: jest.fn().mockResolvedValue(null),
  buildIntentQuotes: jest.fn(),
  isValidFeeCurrency: jest.fn(() => true),
  quoteAssetsForSchool: jest.fn(() => []),
}));

// ── paymentController mocks ──────────────────────────────────────────────────
jest.mock('../backend/src/services/stellarService', () => ({
  verifyTransaction: jest.fn(),
  recordPayment: jest.fn(),
  validatePaymentWithDynamicFee: jest.fn(),
  determineConfirmationState: jest.fn(),
  validatePaymentAmount: jest.fn(),
  syncPayments: jest.fn(),
  syncPaymentsForSchool: jest.fn(),
  finalizeConfirmedPayments: jest.fn(),
}));

jest.mock('../backend/src/config/stellarConfig', () => ({
  server: { transactions: jest.fn(), ledgers: jest.fn() },
  SCHOOL_WALLET: null,
  networkPassphrase: 'Test SDF Network ; September 2015',
  ACCEPTED_ASSETS: {
    XLM: { code: 'XLM', type: 'native', displayName: 'Stellar Lumens', issuer: null },
  },
  isAcceptedAsset: jest.fn((code) => ({ accepted: code === 'XLM' })),
}));

jest.mock('../backend/src/config', () => ({
  IS_TESTNET: true,
  HORIZON_URL: 'https://horizon-testnet.stellar.org',
  SCHOOL_WALLET_ADDRESS: null,
  USDC_ISSUER: null,
  ACCEPTED_ASSET: 'XLM',
  NETWORK: 'testnet',
}));

jest.mock('../backend/src/services/retryService', () => ({
  queueForRetry: jest.fn().mockResolvedValue(undefined),
  startRetryWorker: jest.fn(),
  stopRetryWorker: jest.fn(),
}));

jest.mock('../backend/src/services/currencyConversionService', () => ({
  convertToLocalCurrency: jest.fn().mockResolvedValue({ available: false }),
  _getRates: jest.fn().mockResolvedValue(null),
  captureFiatSnapshot: jest.fn().mockResolvedValue(null),
}));

jest.mock('../backend/src/utils/paymentAuditLogger', () => ({
  makePaymentAuditLogger: jest.fn(() => ({
    success: jest.fn().mockResolvedValue(undefined),
    failure: jest.fn(() => ({ catch: jest.fn() })),
  })),
}));

jest.mock('../backend/src/utils/paymentLimits', () => ({
  getPaymentLimits: jest.fn().mockResolvedValue({ min: 1, max: 1000000 }),
  validatePaymentAmount: jest.fn().mockResolvedValue({ valid: true }),
}));

jest.mock('../backend/src/utils/hashValidator', () => ({
  validateTransactionHash: jest.fn(() => true),
}));

jest.mock('../backend/src/controllers/paymentAdminController', () => ({}));
jest.mock('../backend/src/controllers/paymentQueryController', () => ({}));

const muxedIdUtils = require('../backend/src/utils/muxedId');
const muxedAccountService = require('../backend/src/services/muxedAccountService');
const paymentIngestion = require('../backend/src/services/paymentIngestion');
const paymentController = require('../backend/src/controllers/paymentController');

const SCHOOL_WALLET = 'GSCHOOLWALLET';

function makeStudent(studentId, extra = {}) {
  return {
    studentId,
    name: `Student ${studentId}`,
    feeAmount: 100,
    feeCurrency: 'XLM',
    fees: [],
    deletedAt: null,
    ...extra,
  };
}

beforeEach(() => {
  mockStudents.byId = {};
  mockStudents.byMuxed = {};
  mockSavePayment.mockClear();
  mockUpdateStudentBalance.mockClear();
  mockStudentModel.findOne.mockClear();
  mockStudentModel.find.mockClear();
  mockStudentModel.updateOne.mockClear();
  lockState.active = 0;
});

describe('issue #1805 — muxed-account attribution', () => {
  it('derives a deterministic muxed ID from (schoolId, studentId)', () => {
    const a = muxedIdUtils.deriveMuxedId('SCH1', 'STU1');
    const b = muxedIdUtils.deriveMuxedId('SCH1', 'STU1');
    const c = muxedIdUtils.deriveMuxedId('SCH1', 'STU2');
    const d = muxedIdUtils.deriveMuxedId('SCH2', 'STU1');

    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
    expect(a).toMatch(/^\d+$/);
    expect(BigInt(a) > 0n).toBe(true);
    expect(BigInt(a) < (1n << 64n)).toBe(true);
  });

  it('derives an M… address from the school\'s G… account', () => {
    const address = muxedAccountService.deriveMuxedAddress(SCHOOL_WALLET, '42');
    expect(address).toBe('M42');
    expect(muxedAccountService.getBaseAddress(address)).toBe('GSCHOOLWALLET');
    expect(muxedAccountService.getBaseAddress(SCHOOL_WALLET)).toBe(SCHOOL_WALLET);
  });

  it('derives the same M… address for the same student and school', () => {
    const first = muxedAccountService.deriveStudentMuxedAddress(SCHOOL_WALLET, 'SCH1', 'STU1');
    const second = muxedAccountService.deriveStudentMuxedAddress(SCHOOL_WALLET, 'SCH1', 'STU1');
    expect(first.muxedAddress).toMatch(/^M/);
    expect(first.muxedId).toBe(second.muxedId);
    expect(first.muxedAddress).toBe(second.muxedAddress);
  });

  it('payment instructions and SEP-7 QR codes prefer the M… destination', async () => {
    mockStudents.byId.STU1 = makeStudent('STU1');
    const req = {
      schoolId: 'SCH1',
      school: {
        schoolId: 'SCH1',
        name: 'Test School',
        stellarAddress: SCHOOL_WALLET,
        localCurrency: 'USD',
        feeCurrency: 'XLM',
      },
      params: { studentId: 'STU1' },
      query: {},
      headers: {},
      user: { id: 'admin-1' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    await paymentController.getPaymentInstructions(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    const expected = muxedAccountService.deriveStudentMuxedAddress(SCHOOL_WALLET, 'SCH1', 'STU1');
    expect(body.walletAddress).toBe(SCHOOL_WALLET);
    expect(body.muxedId).toBe(expected.muxedId);
    expect(body.muxedAddress).toBe(expected.muxedAddress);
    expect(body.destination).toBe(expected.muxedAddress);
    expect(body.destination.startsWith('M')).toBe(true);
    expect(body.acceptedAssets[0].destination).toBe(expected.muxedAddress);
    // Memo remains present as a compatibility fallback.
    expect(body.memo).toBe('STU1');
  });

  it('credits a payment to an M… address with no memo', async () => {
    const muxedId = '777';
    const muxedAddress = muxedAccountService.deriveMuxedAddress(SCHOOL_WALLET, muxedId);
    mockStudents.byMuxed[muxedId] = makeStudent('STU1');

    const tx = {
      hash: 'TX_MUXED_NO_MEMO',
      successful: true,
      memo_type: 'none',
      ledger_attr: 123,
      created_at: '2026-01-01T00:00:00Z',
      operations: [
        {
          type: 'payment',
          from: 'GSENDER',
          to: muxedAddress,
          to_muxed_id: muxedId,
          amount: '25',
          asset_type: 'native',
        },
      ],
    };
    const school = {
      schoolId: 'SCH1',
      stellarAddress: SCHOOL_WALLET,
      feeCurrency: 'XLM',
      acceptedAssets: ['XLM'],
    };

    const result = await paymentIngestion.recordTransaction(tx, school, { source: 'test' });

    expect(result.processed).toBe(true);
    expect(result.paymentsRecorded).toBe(1);
    expect(mockSavePayment).toHaveBeenCalledTimes(1);
    const payload = mockSavePayment.mock.calls[0][0];
    expect(payload.studentId).toBe('STU1');
    expect(payload.muxedId).toBe(muxedId);
    expect(payload.muxedAddress).toBe(muxedAddress);
    expect(payload.memo).toBeNull();
    expect(payload.amount).toBe(25);
    expect(payload.txHash).toBe('TX_MUXED_NO_MEMO');
  });

  it('reads op.to_muxed_id before falling back to the memo', async () => {
    const muxedId = '888';
    const muxedAddress = muxedAccountService.deriveMuxedAddress(SCHOOL_WALLET, muxedId);
    mockStudents.byId.MEMO_STU = makeStudent('MEMO_STU');
    mockStudents.byMuxed[muxedId] = makeStudent('MUXED_STU');

    const tx = {
      hash: 'TX_MUXED_WITH_MEMO',
      successful: true,
      memo_type: 'MEMO_TEXT',
      memo: 'MEMO_STU',
      ledger_attr: 124,
      created_at: '2026-01-01T00:00:00Z',
      operations: [
        {
          type: 'payment',
          from: 'GSENDER',
          to: muxedAddress,
          to_muxed_id: muxedId,
          amount: '30',
          asset_type: 'native',
        },
      ],
    };

    const result = await paymentIngestion.recordTransaction(
      tx,
      { schoolId: 'SCH1', stellarAddress: SCHOOL_WALLET, feeCurrency: 'XLM' },
      { source: 'test' },
    );

    expect(result.processed).toBe(true);
    expect(mockSavePayment).toHaveBeenCalledTimes(1);
    expect(mockSavePayment.mock.calls[0][0].studentId).toBe('MUXED_STU');
  });

  it('credits each student in a multi-student transaction by opIndex', async () => {
    const idA = '111';
    const idB = '222';
    const addressA = muxedAccountService.deriveMuxedAddress(SCHOOL_WALLET, idA);
    const addressB = muxedAccountService.deriveMuxedAddress(SCHOOL_WALLET, idB);
    mockStudents.byMuxed[idA] = makeStudent('STU_A');
    mockStudents.byMuxed[idB] = makeStudent('STU_B');

    const tx = {
      hash: 'TX_MULTI_MUXED',
      successful: true,
      memo_type: 'none',
      ledger_attr: 125,
      created_at: '2026-01-01T00:00:00Z',
      operations: [
        {
          type: 'payment',
          from: 'GSENDER',
          to: addressA,
          to_muxed_id: idA,
          amount: '40',
          asset_type: 'native',
        },
        {
          type: 'payment',
          from: 'GSENDER',
          to: addressB,
          to_muxed_id: idB,
          amount: '60',
          asset_type: 'native',
        },
      ],
    };

    const result = await paymentIngestion.recordTransaction(
      tx,
      { schoolId: 'SCH1', stellarAddress: SCHOOL_WALLET, feeCurrency: 'XLM' },
      { source: 'test' },
    );

    expect(result.processed).toBe(true);
    expect(result.paymentsRecorded).toBe(2);
    expect(mockSavePayment).toHaveBeenCalledTimes(2);
    const byStudent = Object.fromEntries(
      mockSavePayment.mock.calls.map(([p]) => [p.studentId, p]),
    );
    expect(byStudent.STU_A.opIndex).toBe(0);
    expect(byStudent.STU_A.amount).toBe(40);
    expect(byStudent.STU_A.muxedId).toBe(idA);
    expect(byStudent.STU_B.opIndex).toBe(1);
    expect(byStudent.STU_B.amount).toBe(60);
    expect(byStudent.STU_B.muxedId).toBe(idB);
    expect(mockUpdateStudentBalance).toHaveBeenCalledWith('SCH1', 'STU_A', expect.any(Object));
    expect(mockUpdateStudentBalance).toHaveBeenCalledWith('SCH1', 'STU_B', expect.any(Object));
  });

  it('keeps memo matching as the fallback path', async () => {
    mockStudents.byId.STU_FALLBACK = makeStudent('STU_FALLBACK');

    const tx = {
      hash: 'TX_MEMO_FALLBACK',
      successful: true,
      memo_type: 'MEMO_TEXT',
      memo: 'STU_FALLBACK',
      ledger_attr: 126,
      created_at: '2026-01-01T00:00:00Z',
      operations: [
        {
          type: 'payment',
          from: 'GSENDER',
          to: SCHOOL_WALLET,
          amount: '55',
          asset_type: 'native',
        },
      ],
    };

    const result = await paymentIngestion.recordTransaction(
      tx,
      { schoolId: 'SCH1', stellarAddress: SCHOOL_WALLET, feeCurrency: 'XLM' },
      { source: 'test' },
    );

    expect(result.processed).toBe(true);
    expect(mockSavePayment).toHaveBeenCalledTimes(1);
    const payload = mockSavePayment.mock.calls[0][0];
    expect(payload.studentId).toBe('STU_FALLBACK');
    expect(payload.memo).toBe('STU_FALLBACK');
    expect(payload.muxedId).toBeNull();
  });
});
