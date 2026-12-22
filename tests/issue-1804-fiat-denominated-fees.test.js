'use strict';

/**
 * Tests for issue #1804 — schools can price fees in fiat or USDC and lock an
 * XLM quote at payment time.
 *
 * Acceptance criteria (from the issue):
 *  1. A school can set "Tuition: 50,000 NGN" (feeCurrency on FeeStructure).
 *  2. POST /api/payments/intent returns a locked quote per accepted asset
 *     with quoteExpiresAt.
 *  3. A payment inside the quote window marks the fee paid even if the
 *     market moved.
 *  4. Payments within ±X% of the quote are accepted as valid (configurable).
 *  5. Reports are in the fee currency, with XLM/USDC breakdowns.
 */

process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost/test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-1234567890abcdef';
process.env.RECEIPT_SIGNATURE_SECRET =
  process.env.RECEIPT_SIGNATURE_SECRET || 'test-receipt-secret-1234567890abcdef';

const mockGetRates = jest.fn();

jest.mock('@stellar/stellar-sdk', () => ({
  Operation: { _fromXDRAmount: (s) => (parseInt(s, 10) / 1e7).toFixed(7) },
  Horizon: { Server: jest.fn().mockImplementation(() => ({})) },
  Networks: {
    TESTNET: 'Test SDF Network ; September 2015',
    PUBLIC: 'Public Global Stellar Network ; September 2015',
  },
  Asset: { native: jest.fn(() => ({ isNative: () => true })) },
  StrKey: { isValidEd25519PublicKey: jest.fn(() => true) },
}), { virtual: true });

jest.mock('../backend/src/services/currencyConversionService', () => ({
  _getRates: (...args) => mockGetRates(...args),
  _getAllowlist: () => ['USD', 'NGN'],
  convertToLocalCurrency: jest.fn().mockResolvedValue({ available: false }),
  convertFeeToLocalCurrency: jest.fn().mockResolvedValue({ available: false }),
  captureFiatSnapshot: jest.fn().mockResolvedValue(null),
}));

const mongoose = require('mongoose');
const FeeStructure = require('../backend/src/models/feeStructureModel');
const feeQuoteService = require('../backend/src/services/feeQuoteService');
const migration040 = require('../backend/migrations/040_backfill_default_fee_currency');

function fiatRates(currency) {
  if (currency === 'NGN') return { rates: { XLM: 1500, USDC: 1550 }, provider: 'coingecko' };
  if (currency === 'USD') return { rates: { XLM: 0.1, USDC: 1 }, provider: 'coingecko' };
  return null;
}

beforeEach(() => {
  mockGetRates.mockReset();
  mockGetRates.mockImplementation(async (currency) => fiatRates(currency));
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
});

describe('issue #1804 — fee currency on FeeStructure', () => {
  it.each(['XLM', 'USDC', 'NGN', 'USD'])('accepts feeCurrency %s', async (feeCurrency) => {
    const fee = new FeeStructure({
      schoolId: 'SCH-1',
      className: 'JSS1',
      feeAmount: 50000,
      feeCurrency,
    });
    await expect(fee.validate()).resolves.toBeUndefined();
    expect(fee.feeCurrency).toBe(feeCurrency);
  });

  it('rejects a currency that is neither XLM, USDC nor ISO-4217', async () => {
    const fee = new FeeStructure({
      schoolId: 'SCH-1',
      className: 'JSS1',
      feeAmount: 50000,
      feeCurrency: 'BITCOIN',
    });
    await expect(fee.validate()).rejects.toThrow(/not a supported fee currency/);
  });

  it('migration 040 backfills legacy documents without feeCurrency to XLM', async () => {
    const docs = {
      feestructures: [{ _id: 'f1', feeCurrency: null }, { _id: 'f2' }, { _id: 'f3', feeCurrency: 'USDC' }],
      paymentintents: [{ _id: 'p1' }],
      students: [{ _id: 's1', fees: [{ category: 'Tuition' }] }],
    };

    function makeCollection(name) {
      const items = docs[name];
      return {
        async updateMany(filter, update) {
          let modifiedCount = 0;
          for (const item of items) {
            const missing = item.feeCurrency === undefined || item.feeCurrency === null || item.feeCurrency === '';
            if (missing && update.$set && update.$set.feeCurrency) {
              item.feeCurrency = update.$set.feeCurrency;
              modifiedCount += 1;
            }
          }
          return { modifiedCount };
        },
        find() {
          let idx = 0;
          return {
            async hasNext() { return idx < items.length; },
            async next() { return items[idx++]; },
          };
        },
        async updateOne(filter, update) {
          const item = items.find((entry) => entry._id === filter._id);
          if (item) Object.assign(item, update.$set);
          return { modifiedCount: 1 };
        },
      };
    }

    const db = { collection: (name) => makeCollection(name) };
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    await migration040.up(db);
    logSpy.mockRestore();

    expect(docs.feestructures[0].feeCurrency).toBe('XLM');
    expect(docs.feestructures[1].feeCurrency).toBe('XLM');
    expect(docs.feestructures[2].feeCurrency).toBe('USDC');
    expect(docs.paymentintents[0].feeCurrency).toBe('XLM');
    expect(docs.students[0].feeCurrency).toBe('XLM');
    expect(docs.students[0].fees[0].feeCurrency).toBe('XLM');
  });
});

describe('issue #1804 — locked quotes', () => {
  it('builds a quote with quoteExpiresAt per accepted asset', async () => {
    const now = new Date('2026-12-21T12:00:00Z');
    const { quotes, quoteExpiresAt } = await feeQuoteService.buildIntentQuotes({
      feeAmount: 50000,
      feeCurrency: 'NGN',
      assets: ['XLM', 'USDC'],
      now,
      ttlMs: 600000,
    });

    expect(quoteExpiresAt).toEqual(new Date('2026-12-21T12:10:00Z'));
    expect(quotes).toHaveLength(2);
    const xlm = quotes.find((q) => q.assetCode === 'XLM');
    const usdc = quotes.find((q) => q.assetCode === 'USDC');
    expect(xlm.amount).toBeCloseTo(50000 / 1500, 5);
    expect(xlm.rate).toBe(1500);
    expect(xlm.expiresAt).toEqual(quoteExpiresAt);
    expect(usdc.rate).toBe(1550);
  });

  it('POST /api/payments/intent returns quotes with quoteExpiresAt', async () => {
    jest.resetModules();
    const mockIntent = {
      _id: 'intent-1',
      toObject: () => ({
        _id: 'intent-1',
        studentId: 'STU001',
        amount: 50000,
        feeCurrency: 'NGN',
        quotes: [{ assetCode: 'XLM', amount: 33.3333333, rate: 1500, expiresAt: new Date('2026-12-21T12:15:00Z') }],
        quoteExpiresAt: new Date('2026-12-21T12:15:00Z'),
      }),
    };

    jest.doMock('../backend/src/models/studentModel', () => ({
      findOne: jest.fn().mockResolvedValue({
        studentId: 'STU001',
        feeAmount: 50000,
        feeCurrency: 'NGN',
        fees: [],
      }),
    }));
    jest.doMock('../backend/src/models/paymentIntentModel', () => ({
      create: jest.fn().mockResolvedValue(mockIntent),
    }));
    jest.doMock('../backend/src/services/stellarService', () => ({
      verifyTransaction: jest.fn(),
      recordPayment: jest.fn(),
      validatePaymentWithDynamicFee: jest.fn(),
      determineConfirmationState: jest.fn(),
    }));
    jest.doMock('../backend/src/utils/paymentLimits', () => ({
      getPaymentLimits: jest.fn().mockResolvedValue({ min: 0.01, max: 1000000 }),
      validatePaymentAmount: jest.fn().mockResolvedValue({ valid: true }),
    }));
    jest.doMock('../backend/src/services/feeQuoteService', () => {
      const actual = jest.requireActual('../backend/src/services/feeQuoteService');
      return {
        ...actual,
        buildIntentQuotes: jest.fn().mockResolvedValue({
          quotes: [{ assetCode: 'XLM', amount: 33.3333333, rate: 1500, expiresAt: new Date('2026-12-21T12:15:00Z') }],
          quoteExpiresAt: new Date('2026-12-21T12:15:00Z'),
        }),
        quoteAssetsForSchool: jest.fn().mockReturnValue(['XLM', 'USDC']),
      };
    });
    jest.doMock('../backend/src/controllers/paymentAdminController', () => ({}));
    jest.doMock('../backend/src/controllers/paymentQueryController', () => ({}));
    jest.doMock('../backend/src/config/stellarConfig', () => ({
      server: {},
      ACCEPTED_ASSETS: {
        XLM: { code: 'XLM', type: 'native', displayName: 'Stellar Lumens', issuer: null },
        USDC: { code: 'USDC', type: 'credit_alphanum4', displayName: 'USD Coin', issuer: 'GI' },
      },
    }));

    const { createPaymentIntent } = require('../backend/src/controllers/paymentController');
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();
    await createPaymentIntent(
      {
        schoolId: 'SCH-1',
        school: { schoolId: 'SCH-1', feeCurrency: 'NGN', acceptedAssets: ['XLM', 'USDC'] },
        body: { studentId: 'STU001' },
      },
      res,
      next,
    );
    if (next.mock.calls.length) throw next.mock.calls[0][0];

    expect(res.status).toHaveBeenCalledWith(201);
    const body = res.json.mock.calls[0][0];
    expect(body.quoteExpiresAt).toEqual(new Date('2026-12-21T12:15:00Z'));
    expect(body.quotes).toHaveLength(1);
    expect(body.quotes[0].assetCode).toBe('XLM');
  });

  it('credits a payment inside the quote window at the quoted rate even if the market moved', async () => {
    const intent = {
      quotes: [
        {
          assetCode: 'XLM',
          amount: 33.3333333,
          rate: 1500, // NGN per XLM at quote time
          rateSource: 'coingecko',
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
      ],
      quoteExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
    };

    // Market moved to 3000 NGN per XLM.
    mockGetRates.mockImplementation(async () => ({ rates: { XLM: 3000, USDC: 3100 }, provider: 'coingecko' }));

    const credit = await feeQuoteService.resolvePaymentCredit({
      assetCode: 'XLM',
      amount: 33.3333333,
      feeCurrency: 'NGN',
      intent,
      now: new Date(),
    });

    expect(credit.rateLocked).toBe(true);
    expect(credit.exchangeRate).toBe(1500);
    expect(credit.creditedAmount).toBeCloseTo(49999.9995, 2);
    expect(credit.creditedFiatAmount).toBeCloseTo(49999.9995, 2);
  });

  it('credits a payment after quote expiry at the receipt-time rate', async () => {
    const expiredAt = new Date(Date.now() - 60 * 1000);
    const intent = {
      quotes: [
        {
          assetCode: 'XLM',
          amount: 33.3333333,
          rate: 1500,
          rateSource: 'coingecko',
          expiresAt: expiredAt,
        },
      ],
      quoteExpiresAt: expiredAt,
    };
    mockGetRates.mockImplementation(async () => ({ rates: { XLM: 3000, USDC: 3100 }, provider: 'coingecko' }));

    const credit = await feeQuoteService.resolvePaymentCredit({
      assetCode: 'XLM',
      amount: 33.3333333,
      feeCurrency: 'NGN',
      intent,
      now: new Date(),
    });

    expect(credit.rateLocked).toBe(false);
    expect(credit.exchangeRate).toBe(3000);
    expect(credit.creditedAmount).toBeCloseTo(99999.999, 1);
  });

  it('stores creditedFiatAmount for fiat-denominated fees', async () => {
    const credit = await feeQuoteService.resolvePaymentCredit({
      assetCode: 'USDC',
      amount: 32,
      feeCurrency: 'NGN',
      intent: null,
      now: new Date(),
    });
    // 32 USDC * 1550 NGN/USDC = 49600 NGN
    expect(credit.creditedAmount).toBeCloseTo(49600, 4);
    expect(credit.creditedFiatAmount).toBeCloseTo(49600, 4);
  });

  it('accepts a payment within the configured tolerance of the quote', () => {
    expect(feeQuoteService.isWithinTolerance(100.4, 100, 2)).toBe(true);
    expect(feeQuoteService.isWithinTolerance(98.0, 100, 2)).toBe(true);
    expect(feeQuoteService.isWithinTolerance(102.1, 100, 2)).toBe(false);

    process.env.FEE_QUOTE_TOLERANCE_PERCENT = '5';
    expect(feeQuoteService.isWithinTolerance(104.5, 100)).toBe(true);
    delete process.env.FEE_QUOTE_TOLERANCE_PERCENT;
  });
});

describe('issue #1804 — receipts and reports', () => {
  it('receipts include the locked rate', async () => {
    jest.resetModules();
    const captured = {};
    jest.doMock('../backend/src/models/receiptModel', () => ({
      findOneAndUpdate: jest.fn(async (filter, update) => {
        captured.filter = filter;
        captured.update = update;
        return update.$setOnInsert;
      }),
    }));
    jest.doMock('../backend/src/models/studentModel', () => ({
      findOne: jest.fn().mockReturnValue({ lean: () => Promise.resolve({ name: 'Alice' }) }),
    }));
    jest.doMock('../backend/src/models/schoolModel', () => ({
      findOne: jest.fn().mockReturnValue({ lean: () => Promise.resolve({ name: 'School' }) }),
    }));

    const { createReceipt, verifyReceiptSignature } = require('../backend/src/services/receiptService');
    const receipt = await createReceipt({
      schoolId: 'SCH-1',
      txHash: 'abc',
      opIndex: 0,
      studentId: 'STU001',
      amount: 33.3333333,
      assetCode: 'XLM',
      feeCurrency: 'NGN',
      creditedAmount: 50000,
      creditedFiatAmount: 50000,
      exchangeRate: 1500,
      rateSource: 'coingecko',
      rateLocked: true,
      quoteExpiresAt: new Date('2026-12-21T12:15:00Z'),
      confirmedAt: new Date('2026-12-21T12:00:00Z'),
      feeValidationStatus: 'valid',
    });

    expect(receipt.exchangeRate).toBe(1500);
    expect(receipt.rateLocked).toBe(true);
    expect(receipt.feeCurrency).toBe('NGN');
    expect(receipt.creditedFiatAmount).toBe(50000);
    expect(verifyReceiptSignature(receipt)).toBe(true);
  });

  it('reports are denominated in the fee currency with XLM/USDC breakdowns', async () => {
    jest.resetModules();
    jest.doMock('../backend/src/models/paymentModel', () => ({
      aggregate: jest.fn().mockResolvedValue([
        {
          date: '2026-12-21',
          assetTotals: { XLM: 33.3333333, USDC: 0 },
          creditedTotals: { NGN: 50000 },
          paymentCount: 1,
          validCount: 1,
          partialCount: 0,
          overpaidCount: 0,
          underpaidCount: 0,
          unknownCount: 0,
          uniqueStudentCount: 1,
          suspiciousCount: 0,
          pendingReviewCount: 0,
          totalFiatAmount: 0,
          fiatSnapshotCount: 0,
          fiatCurrency: null,
        },
      ]),
      distinct: jest.fn().mockResolvedValue(['STU001']),
      find: jest.fn(() => ({
        sort: () => ({ limit: () => ({ select: () => ({ lean: () => Promise.resolve([]) }) }) }),
      })),
    }));
    jest.doMock('../backend/src/models/studentModel', () => ({
      countDocuments: jest.fn().mockResolvedValue(1),
      aggregate: jest.fn().mockResolvedValue([]),
      activeFilter: jest.fn(() => ({ schoolId: 'SCH-1', deletedAt: null })),
    }));
    jest.doMock('../backend/src/models/schoolModel', () => ({
      findOne: jest.fn(() => ({ lean: () => Promise.resolve({ feeCurrency: 'NGN' }) })),
    }));
    jest.doMock('../backend/src/models/feeStructureModel', () => ({}));
    jest.doMock('../backend/src/config/database', () => ({
      POOL_CONFIG: { reportAggregationMaxTimeMS: 5000 },
    }));

    const { generateReport } = require('../backend/src/services/reportService');
    const report = await generateReport({ schoolId: 'SCH-1' });

    expect(report.feeCurrency).toBe('NGN');
    expect(report.summary.feeCurrency).toBe('NGN');
    expect(report.summary.totals).toEqual({ XLM: '33.3333333', USDC: '0' });
    expect(report.summary.creditedTotals).toEqual({ NGN: '50000' });
  });
});
