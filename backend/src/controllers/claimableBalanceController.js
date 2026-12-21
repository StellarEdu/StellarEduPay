'use strict';

/**
 * Claimable balances controller (#1806).
 *
 * GET  /api/claimable-balances          list balances for the school
 * POST /api/claimable-balances/sync     poll Horizon and store new balances
 * POST /api/claimable-balances/:id/claim
 *      auto-submit when the school signer is held, otherwise return XDR
 */

const School = require('../models/schoolModel');
const ClaimableBalance = require('../models/claimableBalanceModel');
const claimableBalanceService = require('../services/claimableBalanceService');

function getSchoolId(req) {
  return String(req.schoolId || req.school?.schoolId || req.query.schoolId || '');
}

function serializeBalance(balance) {
  const doc = typeof balance.toObject === 'function' ? balance.toObject() : balance;
  const now = Date.now();
  const expiresAt = doc.expiresAt ? new Date(doc.expiresAt) : null;
  const msLeft = expiresAt ? expiresAt.getTime() - now : null;
  return {
    ...doc,
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    isExpiringSoon:
      doc.status === 'pending' &&
      msLeft !== null &&
      msLeft >= 0 &&
      msLeft <= claimableBalanceService.DEFAULT_ALERT_WINDOW_MS,
    isExpired: msLeft !== null && msLeft < 0,
  };
}

async function listBalances(req, res, next) {
  try {
    const schoolId = getSchoolId(req);
    if (!schoolId) return res.status(400).json({ error: 'schoolId is required' });

    const query = { schoolId };
    if (req.query.status) query.status = req.query.status;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);

    const balances = await ClaimableBalance.find(query)
      .sort({ createdAt: -1 })
      .limit(limit);
    return res.json({
      schoolId,
      balances: (balances || []).map(serializeBalance),
    });
  } catch (err) {
    return next(err);
  }
}

async function syncBalances(req, res, next) {
  try {
    const schoolId = getSchoolId(req);
    if (!schoolId) return res.status(400).json({ error: 'schoolId is required' });
    const school =
      req.school ||
      (await School.findOne({ schoolId, isActive: true }).lean());
    if (!school) return res.status(404).json({ error: 'School not found' });

    const result = await claimableBalanceService.discoverForSchool(school, {
      source: 'api.sync',
    });
    return res.json({
      schoolId,
      found: result.found,
      recorded: result.recorded,
      balances: (result.balances || []).map(serializeBalance),
    });
  } catch (err) {
    return next(err);
  }
}

async function claimBalance(req, res, next) {
  try {
    const schoolId = getSchoolId(req);
    if (!schoolId) return res.status(400).json({ error: 'schoolId is required' });
    const balanceId = req.params.id || req.body.balanceId;
    if (!balanceId) return res.status(400).json({ error: 'balanceId is required' });

    const school =
      req.school ||
      (await School.findOne({ schoolId, isActive: true }).lean());
    if (!school) return res.status(404).json({ error: 'School not found' });

    const balance = await ClaimableBalance.findOne({ schoolId, balanceId });
    if (!balance) {
      return res.status(404).json({ error: 'Claimable balance not found' });
    }
    if (balance.status === 'credited' || balance.creditedAt) {
      return res.status(409).json({
        error: 'Claimable balance already credited',
        code: 'ALREADY_CLAIMED',
        balance: serializeBalance(balance),
      });
    }

    const result = await claimableBalanceService.claimBalance({
      school,
      balance,
      balanceId,
    });

    if (result.requiresSignature) {
      return res.json({
        requiresSignature: true,
        balanceId,
        xdr: result.xdr,
        networkPassphrase: result.networkPassphrase,
      });
    }

    return res.json({
      requiresSignature: false,
      submitted: true,
      balanceId,
      txHash: result.txHash,
      ledger: result.ledger,
      balance: result.balance ? serializeBalance(result.balance) : undefined,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  listBalances,
  syncBalances,
  claimBalance,
};
