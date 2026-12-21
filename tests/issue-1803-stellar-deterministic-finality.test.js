'use strict';

/**
 * Tests for issue #1803 — Stellar has deterministic finality (SCP), so the
 * ledger-count confirmation/finalization thresholds add latency without adding
 * safety.
 *
 * Acceptance criteria (from the issue):
 *  1. A successful payment is credited, receipted and reported in the same
 *     processing step that detects it.
 *  2. Keep one review dimension: isSuspicious / UNDER_REVIEW short-circuits
 *     to FAILED regardless of ledger depth.
 *  3. The confirmation-threshold code and the finalizer are removed or
 *     reduced to a documented no-op.
 */

process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost/test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-1234567890abcdef';
process.env.RECEIPT_SIGNATURE_SECRET =
  process.env.RECEIPT_SIGNATURE_SECRET || 'test-receipt-secret-1234567890abcdef';

const fs = require('fs');
const path = require('path');

jest.mock('../backend/src/services/transactionService', () => ({ savePayment: jest.fn() }));

jest.mock('@stellar/stellar-sdk', () => ({
  Operation: { _fromXDRAmount: (s) => (parseInt(s, 10) / 1e7).toFixed(7) },
  Horizon: { Server: jest.fn().mockImplementation(() => ({})) },
  Networks: { TESTNET: 'Test SDF Network ; September 2015', PUBLIC: 'Public Global Stellar Network ; September 2015' },
  Asset: { native: jest.fn(() => ({ isNative: () => true })) },
  StrKey: { isValidEd25519PublicKey: jest.fn(() => true) },
}), { virtual: true });

const {
  CONFIRMATION_STATES,
  computeTargetState,
  resolveNextState,
  deriveLegacyConfirmationStatus,
  isConfirmedOrAbove,
} = require('../backend/src/services/paymentConfirmationStateMachine');

describe('issue #1803 — closed-ledger payments are confirmed immediately', () => {
  it('a payment at the ledger tip (depth 0) is CONFIRMED, not DETECTED', () => {
    const target = computeTargetState({
      txLedger: 1000,
      latestLedgerSequence: 1000,
    });
    expect(target).toBe(CONFIRMATION_STATES.CONFIRMED);
    expect(isConfirmedOrAbove(target)).toBe(true);
  });

  it('does not accept or require threshold parameters anymore', () => {
    // Thresholds are ignored: a shallow depth still confirms.
    const target = computeTargetState({
      txLedger: 1000,
      latestLedgerSequence: 1000,
      confirmationThreshold: 99,
      finalizationThreshold: 999,
    });
    expect(target).toBe(CONFIRMATION_STATES.CONFIRMED);
  });

  it('a successful closed-ledger payment is confirmed in one processing step', async () => {
    const stellarService = require('../backend/src/services/stellarService');
    const result = await stellarService.determineConfirmationState(12345, undefined, false);

    expect(result.state).toBe(CONFIRMATION_STATES.CONFIRMED);
    expect(result.confirmationStatus).toBe('confirmed');
    expect(result.changed).toBe(true);
  });

  it('a suspicious payment stays FAILED regardless of ledger depth', () => {
    for (const [txLedger, latest] of Array.from({ length: 5 }, (_, i) => [1000, 1000 + i])) {
      const target = computeTargetState({
        txLedger,
        latestLedgerSequence: latest,
        isSuspicious: true,
      });
      expect(target).toBe(CONFIRMATION_STATES.FAILED);
    }
  });

  it('escapes to FAILED from a non-terminal state', () => {
    const { state, changed } = resolveNextState(
      CONFIRMATION_STATES.DETECTED,
      CONFIRMATION_STATES.FAILED,
    );
    expect(state).toBe(CONFIRMATION_STATES.FAILED);
    expect(changed).toBe(true);
  });

  it('maps FAILED onto the legacy failed status', () => {
    expect(deriveLegacyConfirmationStatus(CONFIRMATION_STATES.FAILED)).toBe('failed');
  });
});

describe('issue #1803 — finalizer and thresholds are gone', () => {
  it('finalizeConfirmedPayments is a documented no-op', async () => {
    const stellarService = require('../backend/src/services/stellarService');
    const result = await stellarService.finalizeConfirmedPayments('sch-1');
    expect(result).toMatchObject({
      processed: 0,
      noop: true,
      reason: 'deterministic_finality',
    });
  });

  it('removes CONFIRMATION_THRESHOLD and FINALIZATION_THRESHOLD from config', () => {
    const config = require('../backend/src/config');
    const stellarConfig = require('../backend/src/config/stellarConfig');
    expect(config).not.toHaveProperty('CONFIRMATION_THRESHOLD');
    expect(config).not.toHaveProperty('FINALIZATION_THRESHOLD');
    expect(stellarConfig).not.toHaveProperty('CONFIRMATION_THRESHOLD');
    expect(stellarConfig).not.toHaveProperty('FINALIZATION_THRESHOLD');

    const source = fs.readFileSync(
      path.join(__dirname, '../backend/src/services/stellarService.js'),
      'utf8',
    );
    expect(source).not.toMatch(/CONFIRMATION_THRESHOLD/);
    expect(source).not.toMatch(/FINALIZATION_THRESHOLD/);
  });

  it('documents SCP finality in docs/stellar-integration.md', () => {
    const doc = fs.readFileSync(
      path.join(__dirname, '../docs/stellar-integration.md'),
      'utf8',
    );
    expect(doc).toMatch(/Stellar Consensus Protocol \(SCP\)/);
    expect(doc).toMatch(/deterministic/i);
  });
});
