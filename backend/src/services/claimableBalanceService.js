'use strict';

/**
 * Claimable balances (#1806).
 *
 * A payment can reach a school wallet as a Stellar claimable balance
 * (CAP-23) instead of a direct `payment` operation. These balances are
 * discovered from Horizon (`GET /claimable_balances`), stored with asset,
 * amount, sponsor, predicate and memo, and attributed to a student. The
 * student is credited only after the balance is claimed.
 */

const ClaimableBalance = require('../models/claimableBalanceModel');
const Student = require('../models/studentModel');
const muxedAccountService = require('./muxedAccountService');
const alertService = require('./alertService');
const logger = require('../utils/logger');

const DEFAULT_ALERT_WINDOW_MS = 24 * 60 * 60 * 1000;
const CREDITABLE_CLAIM_OPS = new Set(['create_claimable_balance']);
const CLAIM_OPS = new Set(['claim_claimable_balance']);

// ── Pure helpers ────────────────────────────────────────────────────────────

function normalizeDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  // Horizon sometimes sends epoch seconds as a string.
  if (/^\d+$/.test(String(value))) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) {
      const date = new Date(asNumber < 1e12 ? asNumber * 1000 : asNumber);
      return Number.isNaN(date.getTime()) ? null : date;
    }
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Earliest deadline encoded by a Stellar claim predicate.
 * Supports unconditional, abs_before, abs_before_epoch, rel_before,
 * and/or/not recursively. Returns null when there is no time bound.
 */
function extractPredicateExpiry(predicate, now = new Date()) {
  if (!predicate || typeof predicate !== 'object') return null;
  const candidates = [];

  if (predicate.abs_before !== undefined && predicate.abs_before !== null) {
    const d = normalizeDate(predicate.abs_before);
    if (d) candidates.push(d);
  }
  if (predicate.abs_before_epoch !== undefined && predicate.abs_before_epoch !== null) {
    const d = normalizeDate(predicate.abs_before_epoch);
    if (d) candidates.push(d);
  }
  if (predicate.rel_before !== undefined && predicate.rel_before !== null) {
    const seconds = Number(predicate.rel_before);
    if (Number.isFinite(seconds)) {
      const base = now instanceof Date ? now : new Date(now);
      candidates.push(new Date(base.getTime() + seconds * 1000));
    }
  }
  for (const key of ['and', 'or']) {
    if (Array.isArray(predicate[key])) {
      for (const child of predicate[key]) {
        const d = extractPredicateExpiry(child, now);
        if (d) candidates.push(d);
      }
    }
  }
  if (predicate.not) {
    const d = extractPredicateExpiry(predicate.not, now);
    if (d) candidates.push(d);
  }
  if (!candidates.length) return null;
  return new Date(Math.min(...candidates.map((d) => d.getTime())));
}

function parseAssetFields(asset, record = {}) {
  if (record.asset_code || record.asset_type) {
    const assetType = record.asset_type || (record.asset_code ? 'credit_alphanum4' : 'native');
    return {
      assetCode: assetType === 'native' ? 'XLM' : record.asset_code || 'XLM',
      assetType,
      assetIssuer: assetType === 'native' ? null : record.asset_issuer || null,
    };
  }
  if (typeof asset === 'string' && asset.length) {
    if (asset === 'native') {
      return { assetCode: 'XLM', assetType: 'native', assetIssuer: null };
    }
    const [code, issuer] = asset.split(':');
    return {
      assetCode: code || 'XLM',
      assetType: (code || '').length <= 4 ? 'credit_alphanum4' : 'credit_alphanum12',
      assetIssuer: issuer || null,
    };
  }
  if (asset && typeof asset === 'object') {
    if (asset.code || asset.assetCode) {
      const type = asset.type || asset.assetType || (asset.issuer ? 'credit_alphanum4' : 'native');
      return {
        assetCode: type === 'native' ? 'XLM' : asset.code || asset.assetCode,
        assetType: type,
        assetIssuer: asset.issuer || asset.assetIssuer || null,
      };
    }
  }
  return { assetCode: 'XLM', assetType: 'native', assetIssuer: null };
}

function muxedIdFromAddress(address) {
  if (!address || typeof address !== 'string' || !address.startsWith('M')) return null;
  try {
    const StellarSdk = require('@stellar/stellar-sdk');
    const raw = Buffer.from(StellarSdk.StrKey.decodeMed25519PublicKey(address));
    if (raw.length !== 40) return null;
    let id = 0n;
    for (let i = 32; i < 40; i += 1) {
      id = (id << 8n) | BigInt(raw[i]);
    }
    return id.toString();
  } catch {
    return null;
  }
}

function claimantMatchesWallet(claimant, walletAddress) {
  if (!claimant) return false;
  const destination = typeof claimant === 'string' ? claimant : claimant.destination;
  if (!destination) return false;
  if (!walletAddress) return true;
  if (destination === walletAddress) return true;
  return muxedAccountService.getBaseAddress(destination) === walletAddress;
}

function findSchoolClaimant(claimants, walletAddress) {
  if (!Array.isArray(claimants)) return null;
  return claimants.find((c) => claimantMatchesWallet(c, walletAddress)) || null;
}

/**
 * Turn a Horizon claimable balance record into the fields stored in MongoDB.
 */
function normalizeClaimableBalance(record, { school, memo = null, now = new Date() } = {}) {
  const walletAddress = school?.stellarAddress || school?.walletAddress || null;
  const claimants = Array.isArray(record.claimants) ? record.claimants : [];
  const schoolClaimant = findSchoolClaimant(claimants, walletAddress);
  const claimantDest = schoolClaimant?.destination || null;
  const predicate = schoolClaimant?.predicate || record.predicate || null;
  const assetFields = parseAssetFields(record.asset, record);
  const muxedAddress = claimantDest && claimantDest.startsWith('M') ? claimantDest : null;
  const muxedId =
    muxedAccountService.normalizeMuxedId(record.to_muxed_id ?? record.muxedId ?? null) ||
    (muxedAddress ? muxedIdFromAddress(muxedAddress) : null);

  return {
    schoolId: String(school?.schoolId || school?._id || school?.id || ''),
    balanceId: record.id || record.balance_id || record.balanceId,
    assetCode: record.assetCode || assetFields.assetCode,
    assetType: record.assetType || assetFields.assetType,
    assetIssuer: record.assetIssuer ?? assetFields.assetIssuer ?? null,
    amount: Number(record.amount),
    sponsor: record.sponsor || record.source_account || null,
    claimant: claimantDest || (claimants[0] && (claimants[0].destination || claimants[0])) || null,
    muxedId: muxedId || null,
    muxedAddress,
    memo: memo ?? record.memo ?? null,
    studentId: record.studentId || null,
    studentDeleted: Boolean(record.studentDeleted),
    claimants,
    predicate,
    expiresAt: record.expiresAt
      ? normalizeDate(record.expiresAt)
      : extractPredicateExpiry(predicate, now),
    status: record.status || 'pending',
    source: record.source || null,
    creatingTxHash: record.creatingTxHash || record.transaction_hash || null,
    claimTxHash: record.claimTxHash || null,
    claimedAt: normalizeDate(record.claimedAt),
  };
}

async function attributeStudent(schoolId, { muxedId, memo }) {
  if (muxedId) {
    const byMuxed = await muxedAccountService.findStudentByMuxedId(schoolId, muxedId);
    if (byMuxed) return { student: byMuxed, deleted: Boolean(byMuxed.deletedAt) };
  }
  if (memo) {
    try {
      const paymentIngestion = require('./paymentIngestion');
      if (typeof paymentIngestion.resolveReference === 'function') {
        const ref = await paymentIngestion.resolveReference(schoolId, memo);
        if (ref && ref.student) {
          return { student: ref.student, deleted: Boolean(ref.studentDeleted || ref.student.deletedAt) };
        }
      }
    } catch {
      // Fall through to a direct student lookup.
    }
    const direct = await Student.findOne({ schoolId, studentId: memo }).catch(() => null);
    if (direct) return { student: direct, deleted: Boolean(direct.deletedAt) };
  }
  return { student: null, deleted: false };
}

async function saveBalance(doc) {
  if (typeof doc.save === 'function') return doc.save();
  return doc;
}

// ── Expiry alerts ───────────────────────────────────────────────────────────

async function maybeAlertExpiry(
  balance,
  { windowMs = DEFAULT_ALERT_WINDOW_MS, now = new Date(), alertFn } = {},
) {
  if (!balance || balance.status !== 'pending') return false;
  const expiresAt = normalizeDate(balance.expiresAt);
  if (!expiresAt) return false;
  const current = now instanceof Date ? now : new Date(now);
  const msLeft = expiresAt.getTime() - current.getTime();
  if (msLeft < 0 || msLeft > windowMs) return false;

  if (balance.alertSentAt) return false;

  const sendAlert = alertFn || alertService.sendAdminAlert;
  const hoursLeft = Math.max(0, Math.round((msLeft / 3600000) * 10) / 10);
  await sendAlert(
    `Claimable balance ${balance.balanceId} expires in ${hoursLeft}h`,
    {
      schoolId: balance.schoolId,
      balanceId: balance.balanceId,
      assetCode: balance.assetCode,
      amount: balance.amount,
      expiresAt: expiresAt.toISOString(),
      studentId: balance.studentId || null,
    },
  );
  balance.alertSentAt = current;
  if (typeof balance.save === 'function') await balance.save();
  else if (balance._id) await ClaimableBalance.updateOne({ _id: balance._id }, { $set: { alertSentAt: current } }).catch(() => {});
  return true;
}

/**
 * Alert on every pending balance whose predicate expires inside the window.
 */
async function checkExpiringBalances({
  schoolId = null,
  windowMs = DEFAULT_ALERT_WINDOW_MS,
  now = new Date(),
  alertFn,
} = {}) {
  const current = now instanceof Date ? now : new Date(now);
  const windowEnd = new Date(current.getTime() + windowMs);
  const query = {
    status: 'pending',
    expiresAt: { $ne: null, $lte: windowEnd },
    alertSentAt: null,
  };
  if (schoolId) query.schoolId = String(schoolId);

  const balances = await ClaimableBalance.find(query);
  let alerted = 0;
  for (const balance of balances || []) {
    if (await maybeAlertExpiry(balance, { windowMs, now: current, alertFn })) alerted += 1;
  }
  return { checked: (balances || []).length, alerted };
}

// ── Record / discover ───────────────────────────────────────────────────────

/**
 * Store (or update) a claimable balance. Attribution is best-effort and the
 * student is NOT credited here — crediting happens only on claim.
 */
async function recordClaimableBalance({
  school,
  record,
  memo = null,
  source = 'horizon',
  now = new Date(),
} = {}) {
  const schoolId = String(school?.schoolId || school?._id || school?.id || '');
  const normalized = normalizeClaimableBalance(record, { school, memo, now });
  normalized.schoolId = normalized.schoolId || schoolId;
  if (!normalized.balanceId) throw new Error('claimable balance is missing an id');

  const existing = await ClaimableBalance.findOne({
    schoolId: normalized.schoolId,
    balanceId: normalized.balanceId,
  });

  if (existing) {
    let changed = false;
    if (memo && !existing.memo) {
      existing.memo = memo;
      changed = true;
    }
    if (normalized.muxedId && !existing.muxedId) {
      existing.muxedId = normalized.muxedId;
      existing.muxedAddress = normalized.muxedAddress || existing.muxedAddress;
      changed = true;
    }
    if (normalized.studentId && !existing.studentId) {
      existing.studentId = normalized.studentId;
      existing.studentDeleted = normalized.studentDeleted;
      changed = true;
    }
    if (!existing.expiresAt && normalized.expiresAt) {
      existing.expiresAt = normalized.expiresAt;
      changed = true;
    }
    if (changed && typeof existing.save === 'function') await existing.save();
    await maybeAlertExpiry(existing, { now });
    return existing;
  }

  const { student, deleted } = await attributeStudent(normalized.schoolId, {
    muxedId: normalized.muxedId,
    memo: normalized.memo,
  });
  if (student) {
    normalized.studentId = student.studentId;
    normalized.studentDeleted = deleted;
  }
  normalized.source = source;

  let saved;
  try {
    saved = await ClaimableBalance.create(normalized);
  } catch (err) {
    if (err && err.code === 11000) {
      saved = await ClaimableBalance.findOne({
        schoolId: normalized.schoolId,
        balanceId: normalized.balanceId,
      });
    } else {
      throw err;
    }
  }
  if (saved) await maybeAlertExpiry(saved, { now });
  return saved;
}

function getServer() {
  return require('../config/stellarConfig').server;
}

/**
 * Poll GET /claimable_balances for the school wallet and store new balances.
 */
async function discoverForSchool(school, { server, now = new Date(), source = 'horizon' } = {}) {
  const walletAddress = school?.stellarAddress || school?.walletAddress;
  if (!school || !walletAddress) return { found: 0, recorded: 0, balances: [] };
  const horizon = server || getServer();

  let page;
  try {
    page = await horizon.claimableBalances().forClaimant(walletAddress).limit(200).call();
  } catch (err) {
    logger.warn('claimableBalanceService: Horizon claimable balances lookup failed', {
      schoolId: school.schoolId,
      error: err.message,
    });
    throw err;
  }

  const records = (page && page.records) || [];
  const stored = [];
  for (const record of records) {
    const claimants = Array.isArray(record.claimants) ? record.claimants : [];
    // forClaimant can return balances where the wallet is a sponsor too; only
    // keep balances the school can actually claim.
    if (claimants.length && !findSchoolClaimant(claimants, walletAddress)) continue;
    const saved = await recordClaimableBalance({ school, record, now, source });
    if (saved) stored.push(saved);
  }
  await checkExpiringBalances({ schoolId: school.schoolId, now });
  return { found: records.length, recorded: stored.length, balances: stored };
}

async function fetchOpsForTransaction(tx) {
  if (Array.isArray(tx?.operations)) return tx.operations;
  if (Array.isArray(tx?._embedded?.records)) return tx._embedded.records;
  try {
    const stellarService = require('./stellarService');
    if (typeof stellarService.fetchAllOperations === 'function') {
      return await stellarService.fetchAllOperations(tx, 'claimableBalanceService.handleTransaction');
    }
  } catch (err) {
    logger.warn('claimableBalanceService: could not fetch transaction operations', {
      txHash: tx?.hash,
      error: err.message,
    });
  }
  return [];
}

/**
 * Handle create_claimable_balance / claim_claimable_balance operations in a
 * school's transaction stream or poller.
 */
async function handleTransaction(tx, school, { source = 'stream', memo = null } = {}) {
  if (!tx || !school) return { created: [], claimed: [] };
  const walletAddress = school.stellarAddress || school.walletAddress;
  const ops = await fetchOpsForTransaction(tx);
  const txMemo = memo ?? (tx.memo_type && tx.memo_type !== 'none' ? tx.memo || null : tx.memo || null);
  const txDate = tx.created_at ? new Date(tx.created_at) : new Date();
  const created = [];
  const claimed = [];

  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index];
    if (!op) continue;

    if (CREDITABLE_CLAIM_OPS.has(op.type)) {
      const claimants = Array.isArray(op.claimants) ? op.claimants : [];
      const schoolClaimant = findSchoolClaimant(claimants, walletAddress);
      if (claimants.length && !schoolClaimant) continue;
      const record = {
        id: op.balance_id || op.balanceId || `${tx.hash}:${index}`,
        asset: op.asset || {
          asset_type: op.asset_type,
          asset_code: op.asset_code,
          asset_issuer: op.asset_issuer,
        },
        asset_type: op.asset_type,
        asset_code: op.asset_code,
        asset_issuer: op.asset_issuer,
        amount: op.amount,
        claimants,
        sponsor: op.source_account || tx.source_account || null,
        creatingTxHash: tx.hash || null,
        source,
      };
      const saved = await recordClaimableBalance({
        school,
        record,
        memo: txMemo,
        source,
        now: txDate,
      });
      if (saved) created.push(saved);
      continue;
    }

    if (CLAIM_OPS ? CLAIM_OPS.has(op.type) : false) {
      const balanceId = op.balance_id || op.balanceId;
      if (!balanceId) continue;
      const claimSource = op.source_account || tx.source_account || null;
      if (
        claimSource &&
        walletAddress &&
        muxedAccountService.getBaseAddress(claimSource) !== walletAddress
      ) {
        // Another claimant claimed this balance — the school did not receive it.
        continue;
      }
      let balance = await ClaimableBalance.findOne({
        schoolId: String(school.schoolId || school._id || school.id || ''),
        balanceId,
      });
      if (!balance && tx.claimableBalance) {
        balance = await recordClaimableBalance({
          school,
          record: tx.claimableBalance,
          memo: txMemo,
          source,
          now: txDate,
        });
      }
      if (!balance) continue;
      balance.status = 'claimed';
      balance.claimTxHash = tx.hash || balance.claimTxHash;
      balance.claimedAt = txDate;
      await saveBalance(balance);
      const result = await creditClaimedBalance(balance, school, {
        claimTxHash: tx.hash,
        ledger: tx.ledger_attr || tx.ledger || null,
        claimedAt: txDate,
        source: `${source}:claimed`,
      });
      claimed.push({ balance, result });
    }
  }

  return { created, claimed };
}

// ── Crediting after claim ───────────────────────────────────────────────────

/**
 * Credit a claimed balance through the normal payment ingestion path.
 * Idempotent: an already-credited balance is skipped.
 */
async function creditClaimedBalance(
  balance,
  school,
  { claimTxHash = null, ledger = null, claimedAt = null, source = 'claimable_balance' } = {},
) {
  if (!balance) throw new Error('creditClaimedBalance requires a balance');
  if (balance.creditedAt || balance.status === 'credited') {
    return { skipped: true, reason: 'already_credited' };
  }
  const walletAddress = school?.stellarAddress || school?.walletAddress;
  const schoolId = String(school?.schoolId || school?._id || school?.id || balance.schoolId || '');
  if (!schoolId || !walletAddress) throw new Error('creditClaimedBalance requires a school');

  const hash = claimTxHash || balance.claimTxHash || `claim-${balance.balanceId}`;
  const assetType = balance.assetType || 'native';
  const payOp = {
    type: 'payment',
    from: balance.sponsor || walletAddress,
    to: balance.muxedAddress || walletAddress,
    to_muxed_id: balance.muxedId || undefined,
    amount: String(balance.amount),
    asset_type: assetType,
    asset_code: assetType === 'native' ? undefined : balance.assetCode,
    asset_issuer: assetType === 'native' ? undefined : balance.assetIssuer || undefined,
  };

  const syntheticTx = {
    hash,
    successful: true,
    memo_type: balance.memo ? 'MEMO_TEXT' : 'none',
    memo: balance.memo || undefined,
    ledger_attr: ledger ?? null,
    created_at: claimedAt ? new Date(claimedAt) : new Date(),
    operations: [payOp],
  };

  const paymentIngestion = require('./paymentIngestion');
  const ingestionSchool = {
    ...school,
    schoolId,
    stellarAddress: walletAddress,
    ingestStartsAt: null,
  };
  const result = await paymentIngestion.recordTransaction(syntheticTx, ingestionSchool, {
    source,
  });

  balance.status = 'credited';
  balance.creditedAt = new Date();
  balance.paymentTxHash = hash;
  if (claimTxHash) balance.claimTxHash = claimTxHash;
  await saveBalance(balance);
  return { skipped: false, ...result };
}

// ── Claim building / submission ─────────────────────────────────────────────

async function buildClaimTransaction({
  school,
  balanceId,
  server,
  networkPassphrase,
} = {}) {
  if (!school) throw new Error('buildClaimTransaction requires a school');
  if (!balanceId) throw new Error('buildClaimTransaction requires a balanceId');
  const StellarSdk = require('@stellar/stellar-sdk');
  const config = require('../config/stellarConfig');
  const horizon = server || getServer();
  const passphrase = networkPassphrase || config.networkPassphrase;
  const source = school.stellarAddress || school.walletAddress;
  const account = await horizon.loadAccount(source);
  let baseFee = '100';
  try {
    if (typeof horizon.fetchBaseFee === 'function') {
      const fetched = await horizon.fetchBaseFee();
      if (fetched) baseFee = String(fetched);
    }
  } catch {
    // Keep the default base fee.
  }
  return new StellarSdk.TransactionBuilder(account, {
    fee: baseFee,
    networkPassphrase: passphrase,
  })
    .addOperation(StellarSdk.Operation.claimClaimableBalance({ balanceId }))
    .setTimeout(180)
    .build();
}

function getSchoolSigner(school) {
  if (!school) return null;
  if (school.signingKeypair) return school.signingKeypair;
  if (school.signingSecret) {
    const StellarSdk = require('@stellar/stellar-sdk');
    return StellarSdk.Keypair.fromSecret(school.signingSecret);
  }
  if (school.encryptedSigningKey) {
    try {
      const { getKeypair } = require('../utils/signerKeyManager');
      return getKeypair(school.encryptedSigningKey);
    } catch (err) {
      logger.warn('claimableBalanceService: could not decrypt school signing key', {
        schoolId: school.schoolId,
        error: err.message,
      });
      return null;
    }
  }
  return null;
}

/**
 * Claim a stored balance. If a school signer is available the transaction is
 * signed and submitted automatically and the student is credited. Otherwise
 * the unsigned XDR is returned for the school to sign.
 */
async function claimBalance({
  school,
  balance,
  balanceId,
  signer = null,
  server,
  networkPassphrase,
} = {}) {
  if (!school) throw new Error('claimBalance requires a school');
  const id = balanceId || balance?.balanceId;
  if (!id) throw new Error('claimBalance requires a balanceId');
  const horizon = server || getServer();
  const activeSigner = signer || getSchoolSigner(school);
  const schoolId = String(school.schoolId || school._id || school.id || '');

  let tx;
  try {
    tx = await buildClaimTransaction({
      school,
      balanceId: id,
      server: horizon,
      networkPassphrase,
    });
  } catch (err) {
    err.code = err.code || 'CLAIM_BUILD_FAILED';
    throw err;
  }

  if (!activeSigner) {
    return {
      requiresSignature: true,
      balanceId: id,
      xdr: tx.toXDR(),
      networkPassphrase: networkPassphrase || require('../config/stellarConfig').networkPassphrase,
    };
  }

  tx.sign(activeSigner);
  const result = await horizon.submitTransaction(tx);
  const claimTxHash = result?.hash || result?.data?.hash || tx.hash().toString('hex');
  const ledger = result?.ledger_attr || result?.ledger || null;

  let stored = balance;
  if (!stored) {
    stored = await ClaimableBalance.findOne({ schoolId, balanceId: id });
  }
  if (stored) {
    stored.status = 'claimed';
    stored.claimTxHash = claimTxHash;
    stored.claimedAt = new Date();
    await saveBalance(stored);
    const credit = await creditClaimedBalance(stored, school, {
      claimTxHash,
      ledger,
      source: 'claimable_balance:auto',
    });
    return {
      requiresSignature: false,
      submitted: true,
      balanceId: id,
      txHash: claimTxHash,
      ledger,
      balance: stored,
      credit,
    };
  }

  return {
    requiresSignature: false,
    submitted: true,
    balanceId: id,
    txHash: claimTxHash,
    ledger,
  };
}

module.exports = {
  DEFAULT_ALERT_WINDOW_MS,
  extractPredicateExpiry,
  parseAssetFields,
  normalizeClaimableBalance,
  claimantMatchesWallet,
  findSchoolClaimant,
  maybeAlertExpiry,
  checkExpiringBalances,
  recordClaimableBalance,
  discoverForSchool,
  handleTransaction,
  creditClaimedBalance,
  buildClaimTransaction,
  getSchoolSigner,
  claimBalance,
};
