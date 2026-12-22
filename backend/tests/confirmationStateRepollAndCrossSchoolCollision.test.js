'use strict';

/**
 * Tests for issue #747's two explicitly requested scenarios that the pure
 * state-machine unit tests (paymentConfirmationStateMachine.test.js) can't
 * cover on their own, because they involve stellarService's Horizon/DB
 * integration:
 *
 *   1. Re-polling the same tx (same Horizon ledger range) never advances a
 *      payment's confirmationState incorrectly.
 *   2. Memo collision detection across schools (detectCrossSchoolMemoCollision).
 */

jest.mock('../src/config/index', () => ({
  MONGO_URI: 'mongodb://localhost/test',
  PORT: 5000,
  STELLAR_NETWORK: 'testnet',
  IS_TESTNET: true,
  HORIZON_URL: 'https://horizon-testnet.stellar.org',
  STELLAR_TIMEOUT_MS: 3000,
  CONFIRMATION_THRESHOLD: 2,
  FINALIZATION_THRESHOLD: 10,
  // paymentLimits.js (loaded transitively via stellarService) builds Decimals
  // from these at module load — omitting them throws [DecimalError] undefined.
  MIN_PAYMENT_AMOUNT: 0.01,
  MAX_PAYMENT_AMOUNT: 100000,
}));


jest.mock('@stellar/stellar-sdk', () => ({
  Operation: { _fromXDRAmount: (s) => (parseInt(s, 10) / 1e7).toFixed(7) },
  Horizon: { Server: jest.fn().mockImplementation(() => ({})) },
  Networks: { TESTNET: 'Test SDF Network ; September 2015', PUBLIC: 'Public Global Stellar Network ; September 2015' },
  Asset: { native: jest.fn(() => ({ isNative: () => true })) },
  StrKey: { isValidEd25519PublicKey: jest.fn(() => true) },
}), { virtual: true });
const mockLedgerCall = jest.fn();
jest.mock('../src/config/stellarConfig', () => ({
  server: {
    ledgers: () => ({
      order: () => ({
        limit: () => ({
          call: (...args) => mockLedgerCall(...args),
        }),
      }),
    }),
  },
  networkPassphrase: 'Test SDF Network ; September 2015',
  isAcceptedAsset: () => ({ accepted: true }),
  CONFIRMATION_THRESHOLD: 2,
  FINALIZATION_THRESHOLD: 10,
}));

jest.mock('../src/models/paymentModel');
jest.mock('../src/models/studentModel');
jest.mock('../src/models/paymentIntentModel');
jest.mock('../src/services/transactionService', () => ({ savePayment: jest.fn() }));

const Payment = require('../src/models/paymentModel');
const {
  determineConfirmationState,
  detectCrossSchoolMemoCollision,
} = require('../src/services/stellarService');
const { CONFIRMATION_STATES } = require('../src/services/paymentConfirmationStateMachine');

function setLatestLedger(sequence) {
  mockLedgerCall.mockResolvedValue({ records: [{ sequence }] });
}

describe('determineConfirmationState — re-poll idempotency (#1803)', () => {
  const TX_LEDGER = 1000;

  beforeEach(() => {
    mockLedgerCall.mockReset();
  });

  it('confirms a closed-ledger tx immediately without fetching the latest ledger', async () => {
    const first = await determineConfirmationState(TX_LEDGER, CONFIRMATION_STATES.DETECTED, false);
    expect(first.state).toBe(CONFIRMATION_STATES.CONFIRMED);
    expect(first.changed).toBe(true);
    expect(mockLedgerCall).not.toHaveBeenCalled();
  });

  it('re-polling an already-confirmed tx is a no-op', async () => {
    const first = await determineConfirmationState(TX_LEDGER, CONFIRMATION_STATES.DETECTED, false);
    expect(first.state).toBe(CONFIRMATION_STATES.CONFIRMED);

    const second = await determineConfirmationState(TX_LEDGER, first.state, false);
    expect(second.state).toBe(CONFIRMATION_STATES.CONFIRMED);
    expect(second.changed).toBe(false);

    const third = await determineConfirmationState(TX_LEDGER, second.state, false);
    expect(third.state).toBe(CONFIRMATION_STATES.CONFIRMED);
    expect(third.changed).toBe(false);
  });

  it('routes to failed when isSuspicious is true, and re-polling keeps it failed', async () => {
    const failed = await determineConfirmationState(TX_LEDGER, CONFIRMATION_STATES.DETECTED, true);
    expect(failed.state).toBe(CONFIRMATION_STATES.FAILED);
    expect(failed.confirmationStatus).toBe('failed');

    const repoll = await determineConfirmationState(TX_LEDGER, failed.state, false);
    expect(repoll.state).toBe(CONFIRMATION_STATES.FAILED);
    expect(repoll.changed).toBe(false);
  });
});

describe('detectCrossSchoolMemoCollision', () => {
  const schoolId = 'SCH-A';
  const memo = 'STU001';
  const senderAddress = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
  const txDate = new Date('2026-06-21T12:00:00Z');

  beforeEach(() => {
    Payment.findOne.mockReset();
  });

  it('returns a non-excluding hint when the same sender paid the same memo at another school within 24h', async () => {
    Payment.findOne.mockResolvedValue({ schoolId: 'SCH-B' });

    const result = await detectCrossSchoolMemoCollision(memo, schoolId, txDate, senderAddress);

    expect(result.suspicious).toBe(false);
    expect(result.hint).toBe('same_sender_cross_school_memo');
    expect(Payment.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        schoolId: { $ne: schoolId },
        studentId: memo,
        senderAddress,
      }),
    );
  });

  it('does not flag when no other school used the memo recently', async () => {
    Payment.findOne.mockResolvedValue(null);

    const result = await detectCrossSchoolMemoCollision(memo, schoolId, txDate, senderAddress);

    expect(result.suspicious).toBe(false);
    expect(result.hint).toBeNull();
  });

  it('scopes the lookup to the trailing 24h window', async () => {
    Payment.findOne.mockResolvedValue(null);

    await detectCrossSchoolMemoCollision(memo, schoolId, txDate, senderAddress);

    const queryArg = Payment.findOne.mock.calls[0][0];
    const windowStart = queryArg.confirmedAt.$gte;
    expect(txDate.getTime() - windowStart.getTime()).toBe(24 * 60 * 60 * 1000);
  });
});
