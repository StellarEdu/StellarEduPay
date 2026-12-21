'use strict';

/**
 * Tests for issue #1806 — payments that arrive as claimable balances.
 *
 * Acceptance criteria:
 *  1. Claimable balances for school wallets appear in the admin UI/API.
 *  2. A claimable balance is credited to the right student once claimed.
 *  3. Balances nearing predicate expiry raise an alert.
 */

process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost/test';

jest.mock('@stellar/stellar-sdk', () => {
  const tx = {
    toXDR: jest.fn(() => 'MOCK_XDR'),
    sign: jest.fn(),
    hash: jest.fn(() => ({ toString: () => 'MOCK_TX_HASH' })),
  };
  return {
    __mockTx: tx,
    TransactionBuilder: jest.fn(() => ({
      addOperation() { return this; },
      setTimeout() { return this; },
      build: jest.fn(() => tx),
    })),
    Operation: {
      claimClaimableBalance: jest.fn((args) => ({ type: 'claimClaimableBalance', ...args })),
    },
    Keypair: {
      fromSecret: jest.fn(() => ({ publicKey: () => 'GSCHOOL', sign: jest.fn() })),
    },
    StrKey: {
      isValidEd25519PublicKey: jest.fn((a) => typeof a === 'string' && a.startsWith('G')),
      decodeEd25519PublicKey: jest.fn(() => Buffer.alloc(32, 9)),
      encodeEd25519PublicKey: jest.fn(() => 'GSCHOOL'),
      encodeMed25519PublicKey: jest.fn((buf) => `M${buf.readBigUInt64BE(32).toString()}`),
      decodeMed25519PublicKey: jest.fn((address) => {
        const buf = Buffer.alloc(40);
        buf.writeBigUInt64BE(BigInt(address.slice(1)), 32);
        return buf;
      }),
    },
    Networks: {
      TESTNET: 'Test SDF Network ; September 2015',
      PUBLIC: 'Public Global Stellar Network ; September 2015',
    },
  };
}, { virtual: true });

jest.mock('../backend/src/config/stellarConfig', () => ({
  server: {},
  networkPassphrase: 'Test SDF Network ; September 2015',
  ACCEPTED_ASSETS: { XLM: { code: 'XLM', type: 'native' } },
}));

const mockBalances = [];
const mockClaimableModel = {
  findOne: jest.fn(async (query) => {
    return mockBalances.find((b) => {
      if (query && query.schoolId !== undefined && b.schoolId !== query.schoolId) return false;
      if (query && query.balanceId !== undefined && b.balanceId !== query.balanceId) return false;
      if (query && query._id !== undefined && b._id !== query._id) return false;
      return true;
    }) || null;
  }),
  create: jest.fn(async (data) => {
    const doc = {
      ...data,
      _id: data.balanceId,
      async save() { return this; },
    };
    mockBalances.push(doc);
    return doc;
  }),
  find: jest.fn(async (query) => {
    return mockBalances.filter((b) => {
      if (query && query.schoolId && b.schoolId !== query.schoolId) return false;
      if (query && query.status && b.status !== query.status) return false;
      if (query && query.alertSentAt === null && b.alertSentAt !== null) return false;
      if (query && query.expiresAt && query.expiresAt.$lte) {
        if (!b.expiresAt) return false;
        if (new Date(b.expiresAt).getTime() > new Date(query.expiresAt.$lte).getTime()) return false;
      }
      return true;
    });
  }),
  updateOne: jest.fn(async () => ({ modifiedCount: 1 })),
};
jest.mock('../backend/src/models/claimableBalanceModel', () => mockClaimableModel);

const mockStudentModel = {
  findOne: jest.fn(async (query) => {
    if (query && query.studentId) {
      return { studentId: query.studentId, deletedAt: null };
    }
    return null;
  }),
  find: jest.fn(() => ({ limit: jest.fn().mockResolvedValue([]) })),
  updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
};
jest.mock('../backend/src/models/studentModel', () => mockStudentModel);

const mockRecordTransaction = jest.fn().mockResolvedValue({
  processed: true,
  payments: [{ studentId: 'STU1' }],
  paymentsRecorded: 1,
});
const mockResolveReference = jest.fn(async (schoolId, memo) => ({
  student: { studentId: memo, deletedAt: null },
  intent: null,
  lateIntent: false,
  studentDeleted: false,
}));
jest.mock('../backend/src/services/paymentIngestion', () => ({
  recordTransaction: (...args) => mockRecordTransaction(...args),
  resolveReference: (...args) => mockResolveReference(...args),
}));

const mockSendAdminAlert = jest.fn().mockResolvedValue(undefined);
jest.mock('../backend/src/services/alertService', () => ({
  sendAdminAlert: (...args) => mockSendAdminAlert(...args),
}));

const StellarSdk = require('@stellar/stellar-sdk');
const claimableBalanceService = require('../backend/src/services/claimableBalanceService');

const SCHOOL = { schoolId: 'SCH1', stellarAddress: 'GSCHOOL' };

beforeEach(() => {
  mockBalances.length = 0;
  mockRecordTransaction.mockClear();
  mockResolveReference.mockClear();
  mockSendAdminAlert.mockClear();
  mockClaimableModel.findOne.mockClear();
  mockClaimableModel.create.mockClear();
  mockClaimableModel.find.mockClear();
  StellarSdk.TransactionBuilder.mockClear();
  StellarSdk.Operation.claimClaimableBalance.mockClear();
  StellarSdk.__mockTx.sign.mockClear();
  StellarSdk.__mockTx.toXDR.mockClear();
});

describe('issue #1806 — claimable-balance crediting', () => {
  it('polls GET /claimable_balances for each active school wallet', async () => {
    const call = jest.fn().mockResolvedValue({
      records: [
        {
          id: 'BAL_DISCOVER',
          asset: 'native',
          amount: '12.5000000',
          sponsor: 'GSPONSOR',
          claimants: [{ destination: 'GSCHOOL', predicate: { unconditional: true } }],
        },
        {
          id: 'BAL_OTHER_WALLET',
          asset: 'native',
          amount: '5.0000000',
          sponsor: 'GSPONSOR',
          claimants: [{ destination: 'GOTHER', predicate: { unconditional: true } }],
        },
      ],
    });
    const limit = jest.fn(() => ({ call }));
    const forClaimant = jest.fn(() => ({ limit }));
    const server = { claimableBalances: jest.fn(() => ({ forClaimant })) };

    const result = await claimableBalanceService.discoverForSchool(SCHOOL, { server });

    expect(server.claimableBalances).toHaveBeenCalledTimes(1);
    expect(forClaimant).toHaveBeenCalledWith('GSCHOOL');
    expect(limit).toHaveBeenCalledWith(200);
    expect(result.found).toBe(2);
    expect(result.recorded).toBe(1);
    expect(mockBalances).toHaveLength(1);
    expect(mockBalances[0].balanceId).toBe('BAL_DISCOVER');
    expect(mockBalances[0].status).toBe('pending');
  });

  it('handles create_claimable_balance operations in the school\'s transaction stream', async () => {
    const tx = {
      hash: 'CREATE_TX',
      memo_type: 'MEMO_TEXT',
      memo: 'STU1',
      created_at: '2026-06-01T00:00:00Z',
      operations: [
        {
          type: 'create_claimable_balance',
          asset: 'USDC:GISSUER',
          amount: '15.0000000',
          source_account: 'GSPONSOR',
          claimants: [
            {
              destination: 'GSCHOOL',
              predicate: { abs_before: '2026-07-01T00:00:00Z' },
            },
          ],
        },
      ],
    };

    const result = await claimableBalanceService.handleTransaction(tx, SCHOOL, {
      source: 'stream',
    });

    expect(result.created).toHaveLength(1);
    expect(result.claimed).toHaveLength(0);
    expect(mockBalances).toHaveLength(1);
    const stored = mockBalances[0];
    expect(stored.balanceId).toBe('CREATE_TX:0');
    expect(stored.assetCode).toBe('USDC');
    expect(stored.assetType).toBe('credit_alphanum4');
    expect(stored.assetIssuer).toBe('GISSUER');
    expect(stored.amount).toBe(15);
    expect(stored.sponsor).toBe('GSPONSOR');
    expect(stored.memo).toBe('STU1');
    expect(stored.predicate).toEqual({ abs_before: '2026-07-01T00:00:00Z' });
    expect(stored.expiresAt.toISOString()).toBe('2026-07-01T00:00:00.000Z');
    expect(stored.creatingTxHash).toBe('CREATE_TX');
    expect(stored.studentId).toBe('STU1');
    expect(mockRecordTransaction).not.toHaveBeenCalled();
  });

  it('records claimable balances with asset, amount, sponsor, predicates and memo', async () => {
    const stored = await claimableBalanceService.recordClaimableBalance({
      school: SCHOOL,
      memo: 'STU1',
      source: 'test',
      record: {
        id: 'BAL_FIELDS',
        asset: 'native',
        amount: '42.5',
        sponsor: 'GSPONSOR',
        claimants: [
          {
            destination: 'GSCHOOL',
            predicate: { and: [{ abs_before: '2026-08-01T00:00:00Z' }] },
          },
        ],
      },
    });

    expect(stored).toMatchObject({
      schoolId: 'SCH1',
      balanceId: 'BAL_FIELDS',
      assetCode: 'XLM',
      assetType: 'native',
      amount: 42.5,
      sponsor: 'GSPONSOR',
      memo: 'STU1',
      status: 'pending',
      studentId: 'STU1',
    });
    expect(stored.predicate).toEqual({ and: [{ abs_before: '2026-08-01T00:00:00Z' }] });
    expect(stored.expiresAt.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    expect(mockRecordTransaction).not.toHaveBeenCalled();
  });

  it('attributes a claimable balance through its creating transaction\'s memo', async () => {
    const tx = {
      hash: 'CREATE_MEMO_TX',
      memo_type: 'MEMO_TEXT',
      memo: 'STU_MEMO',
      created_at: '2026-06-01T00:00:00Z',
      operations: [
        {
          type: 'create_claimable_balance',
          asset: 'native',
          amount: '8',
          source_account: 'GSPONSOR',
          claimants: [{ destination: 'GSCHOOL', predicate: { unconditional: true } }],
        },
      ],
    };

    await claimableBalanceService.handleTransaction(tx, SCHOOL, { source: 'stream' });

    expect(mockResolveReference).toHaveBeenCalledWith('SCH1', 'STU_MEMO');
    expect(mockBalances[0].studentId).toBe('STU_MEMO');
    expect(mockBalances[0].memo).toBe('STU_MEMO');
  });

  it('does not credit a claimable balance until it is claimed', async () => {
    await claimableBalanceService.handleTransaction(
      {
        hash: 'CREATE_WAIT_TX',
        memo_type: 'MEMO_TEXT',
        memo: 'STU1',
        created_at: '2026-06-01T00:00:00Z',
        operations: [
          {
            type: 'create_claimable_balance',
            balance_id: 'BAL_CLAIMABLE',
            asset: 'native',
            amount: '20',
            source_account: 'GSPONSOR',
            claimants: [{ destination: 'GSCHOOL', predicate: { unconditional: true } }],
          },
        ],
      },
      SCHOOL,
      { source: 'stream' },
    );

    expect(mockRecordTransaction).not.toHaveBeenCalled();
    expect(mockBalances[0].status).toBe('pending');

    const claimResult = await claimableBalanceService.handleTransaction(
      {
        hash: 'CLAIM_TX_1',
        ledger_attr: 555,
        created_at: '2026-06-02T00:00:00Z',
        operations: [
          {
            type: 'claim_claimable_balance',
            balance_id: 'BAL_CLAIMABLE',
            source_account: 'GSCHOOL',
          },
        ],
      },
      SCHOOL,
      { source: 'stream' },
    );

    expect(claimResult.claimed).toHaveLength(1);
    expect(mockRecordTransaction).toHaveBeenCalledTimes(1);
    const [syntheticTx, ingestionSchool, options] = mockRecordTransaction.mock.calls[0];
    expect(syntheticTx.hash).toBe('CLAIM_TX_1');
    expect(syntheticTx.successful).toBe(true);
    expect(syntheticTx.memo).toBe('STU1');
    expect(syntheticTx.operations[0]).toMatchObject({
      type: 'payment',
      to: 'GSCHOOL',
      amount: '20',
      asset_type: 'native',
    });
    expect(ingestionSchool.schoolId).toBe('SCH1');
    expect(options.source).toContain('claimed');
    expect(mockBalances[0].status).toBe('credited');
    expect(mockBalances[0].claimTxHash).toBe('CLAIM_TX_1');
    expect(mockBalances[0].creditedAt).toBeInstanceOf(Date);
  });

  it('submits claimClaimableBalance automatically when a school signer is held', async () => {
    const balance = {
      schoolId: 'SCH1',
      balanceId: 'BAL_AUTO',
      assetCode: 'XLM',
      assetType: 'native',
      amount: 10,
      sponsor: 'GSPONSOR',
      memo: 'STU1',
      status: 'pending',
      expiresAt: new Date('2026-08-01T00:00:00Z'),
      async save() { return this; },
    };
    mockBalances.push(balance);

    const server = {
      loadAccount: jest.fn().mockResolvedValue({ accountId: () => 'GSCHOOL' }),
      fetchBaseFee: jest.fn().mockResolvedValue(100),
      submitTransaction: jest.fn().mockResolvedValue({ hash: 'SUBMITTED_HASH', ledger: 900 }),
    };
    const signer = { publicKey: () => 'GSCHOOL', sign: jest.fn() };

    const result = await claimableBalanceService.claimBalance({
      school: SCHOOL,
      balance,
      balanceId: 'BAL_AUTO',
      signer,
      server,
      networkPassphrase: 'Test SDF Network ; September 2015',
    });

    expect(StellarSdk.Operation.claimClaimableBalance).toHaveBeenCalledWith({
      balanceId: 'BAL_AUTO',
    });
    expect(StellarSdk.__mockTx.sign).toHaveBeenCalledWith(signer);
    expect(server.submitTransaction).toHaveBeenCalledWith(StellarSdk.__mockTx);
    expect(result.requiresSignature).toBe(false);
    expect(result.submitted).toBe(true);
    expect(result.txHash).toBe('SUBMITTED_HASH');
    expect(result.ledger).toBe(900);
    expect(mockRecordTransaction).toHaveBeenCalledTimes(1);
    expect(balance.status).toBe('credited');
    expect(balance.claimTxHash).toBe('SUBMITTED_HASH');
  });

  it('exposes a Claim action that returns an XDR for the school to sign', async () => {
    const balance = {
      schoolId: 'SCH1',
      balanceId: 'BAL_XDR',
      assetCode: 'XLM',
      assetType: 'native',
      amount: 10,
      status: 'pending',
      async save() { return this; },
    };
    mockBalances.push(balance);

    const server = {
      loadAccount: jest.fn().mockResolvedValue({ accountId: () => 'GSCHOOL' }),
      fetchBaseFee: jest.fn().mockResolvedValue(100),
      submitTransaction: jest.fn(),
    };

    const result = await claimableBalanceService.claimBalance({
      school: SCHOOL,
      balance,
      balanceId: 'BAL_XDR',
      server,
      networkPassphrase: 'Test SDF Network ; September 2015',
    });

    expect(result.requiresSignature).toBe(true);
    expect(result.balanceId).toBe('BAL_XDR');
    expect(result.xdr).toBe('MOCK_XDR');
    expect(result.networkPassphrase).toBe('Test SDF Network ; September 2015');
    expect(server.submitTransaction).not.toHaveBeenCalled();
    expect(StellarSdk.__mockTx.sign).not.toHaveBeenCalled();
    expect(mockRecordTransaction).not.toHaveBeenCalled();
    expect(balance.status).toBe('pending');
  });

  it('alerts when a claimable balance predicate is close to expiring', async () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const soon = new Date(now.getTime() + 2 * 60 * 60 * 1000);
    mockBalances.push({
      schoolId: 'SCH1',
      balanceId: 'BAL_EXPIRING',
      assetCode: 'XLM',
      assetType: 'native',
      amount: 5,
      status: 'pending',
      expiresAt: soon,
      alertSentAt: null,
      async save() { return this; },
    });
    mockBalances.push({
      schoolId: 'SCH1',
      balanceId: 'BAL_FAR',
      assetCode: 'XLM',
      assetType: 'native',
      amount: 5,
      status: 'pending',
      expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      alertSentAt: null,
      async save() { return this; },
    });

    const first = await claimableBalanceService.checkExpiringBalances({
      schoolId: 'SCH1',
      now,
    });

    expect(first.alerted).toBe(1);
    expect(mockSendAdminAlert).toHaveBeenCalledTimes(1);
    const [message, details] = mockSendAdminAlert.mock.calls[0];
    expect(message).toContain('BAL_EXPIRING');
    expect(details.balanceId).toBe('BAL_EXPIRING');
    expect(mockBalances.find((b) => b.balanceId === 'BAL_EXPIRING').alertSentAt).toEqual(now);

    const second = await claimableBalanceService.checkExpiringBalances({
      schoolId: 'SCH1',
      now,
    });
    expect(second.alerted).toBe(0);
    expect(mockSendAdminAlert).toHaveBeenCalledTimes(1);
  });
});
