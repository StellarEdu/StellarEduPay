'use strict';

/**
 * Fee quote service (#1804).
 *
 * Schools price fees in XLM, USDC or an ISO-4217 fiat currency. A payment can
 * arrive in any asset the school accepts, so a payment intent carries a quote
 * for each accepted asset with a fixed conversion rate and `expiresAt`.
 *
 * - Inside the quote window, the payment is credited at the locked quote rate.
 * - After the quote expires (or when there is no quote), the payment is
 *   credited at the receipt-time rate from the price feed.
 * - A payment within the configured tolerance of the quoted amount is accepted
 *   as valid (FEE_QUOTE_TOLERANCE_PERCENT, default 2%).
 *
 * Amounts credited toward balances are always expressed in the fee currency.
 */

const Decimal = require('decimal.js');
const stellarConfig = require('../config/stellarConfig');
const currencyConversionService = require('./currencyConversionService');
const logger = require('../utils/logger').child('FeeQuoteService');

const CRYPTO_ASSETS = new Set(['XLM', 'USDC']);
const ISO4217_RE = /^[A-Z]{3}$/;

const DEFAULT_QUOTE_TTL_MS = parseInt(process.env.FEE_QUOTE_TTL_MS || '900000', 10); // 15 min
const DEFAULT_TOLERANCE_PERCENT = parseFloat(process.env.FEE_QUOTE_TOLERANCE_PERCENT || '2');

function normalizeCurrency(code) {
  return String(code || 'XLM').trim().toUpperCase();
}

function isValidFeeCurrency(code) {
  const normalized = normalizeCurrency(code);
  return CRYPTO_ASSETS.has(normalized) || ISO4217_RE.test(normalized);
}

function isFiat(code) {
  return !CRYPTO_ASSETS.has(normalizeCurrency(code));
}

function getQuoteTtlMs() {
  const configured = parseInt(process.env.FEE_QUOTE_TTL_MS, 10);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_QUOTE_TTL_MS;
}

function getTolerancePercent() {
  const configured = parseFloat(process.env.FEE_QUOTE_TOLERANCE_PERCENT);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_TOLERANCE_PERCENT;
}

function round7(value) {
  return parseFloat(Number(value).toFixed(7));
}

async function getRateEntry(currency) {
  const getRates = currencyConversionService._getRates || currencyConversionService.getRates;
  if (typeof getRates !== 'function') return null;
  try {
    return await getRates(currency);
  } catch (err) {
    logger.warn('Could not load exchange rates', { currency, error: err.message });
    return null;
  }
}

/**
 * Conversion rate: units of `feeCurrency` per 1 unit of `assetCode`.
 * Returns null when the rate is unavailable.
 *
 * @param {string} feeCurrency
 * @param {string} assetCode
 * @returns {Promise<{rate: number, rateSource: string, baseCurrency: string}|null>}
 */
async function getConversionRate(feeCurrency, assetCode) {
  const feeCur = normalizeCurrency(feeCurrency);
  const asset = normalizeCurrency(assetCode);

  if (feeCur === asset) {
    return { rate: 1, rateSource: 'same_asset', baseCurrency: feeCur };
  }

  const base = isFiat(feeCur) ? feeCur : 'USD';
  const entry = await getRateEntry(base);
  if (!entry || !entry.rates) return null;

  const rateAsset = Number(entry.rates[asset]);
  const rateFee = isFiat(feeCur) ? 1 : Number(entry.rates[feeCur]);
  if (!Number.isFinite(rateAsset) || rateAsset <= 0) return null;
  if (!Number.isFinite(rateFee) || rateFee <= 0) return null;

  return {
    rate: rateAsset / rateFee,
    rateSource: entry.provider || 'price_feed',
    baseCurrency: base,
  };
}

/**
 * Convert a fee amount in `feeCurrency` into the amount due in `assetCode`.
 *
 * @param {number} feeAmount
 * @param {string} feeCurrency
 * @param {string} assetCode
 * @returns {Promise<{assetCode: string, amount: number, rate: number, rateSource: string}|null>}
 */
async function computeAssetAmount(feeAmount, feeCurrency, assetCode) {
  const amount = Number(feeAmount);
  if (!Number.isFinite(amount) || amount < 0) return null;

  const conv = await getConversionRate(feeCurrency, assetCode);
  if (!conv) return null;

  const assetAmount = new Decimal(amount)
    .div(new Decimal(conv.rate))
    .toDecimalPlaces(7, Decimal.ROUND_HALF_UP)
    .toNumber();

  return {
    assetCode: normalizeCurrency(assetCode),
    amount: assetAmount,
    rate: conv.rate,
    rateSource: conv.rateSource,
  };
}

/**
 * Assets a school advertises. Uses the school's declared assets intersected
 * with the platform list, falling back to the platform list.
 */
function quoteAssetsForSchool(school) {
  const platform = Object.keys(stellarConfig.ACCEPTED_ASSETS || {});
  const declared = Array.isArray(school?.acceptedAssets)
    ? school.acceptedAssets.map(normalizeCurrency).filter((code) => platform.includes(code))
    : [];
  if (declared.length > 0) return [...new Set(declared)];
  if (platform.length > 0) return platform;
  return ['XLM', 'USDC'];
}

/**
 * Build locked quotes for a payment intent.
 *
 * @param {object} params
 * @param {number} params.feeAmount
 * @param {string} params.feeCurrency
 * @param {string[]} [params.assets]
 * @param {Date} [params.now]
 * @param {number} [params.ttlMs]
 * @returns {Promise<{quotes: Array<object>, quoteExpiresAt: Date|null}>}
 */
async function buildIntentQuotes({
  feeAmount,
  feeCurrency,
  assets,
  now = new Date(),
  ttlMs,
}) {
  const feeCur = normalizeCurrency(feeCurrency);
  const expiresAt = new Date(now.getTime() + (ttlMs ?? getQuoteTtlMs()));
  const requestedAssets = Array.isArray(assets) && assets.length > 0
    ? assets
    : ['XLM', 'USDC'];

  const quotes = [];
  for (const assetCode of [...new Set(requestedAssets.map(normalizeCurrency))]) {
    const quote = await computeAssetAmount(feeAmount, feeCur, assetCode);
    if (!quote) continue;
    quotes.push({
      ...quote,
      feeCurrency: feeCur,
      feeAmount: Number(feeAmount),
      expiresAt,
    });
  }

  return {
    quotes,
    quoteExpiresAt: quotes.length > 0 ? expiresAt : null,
  };
}

function isQuoteValid(quote, now = new Date()) {
  if (!quote) return false;
  const expiresAt = quote.expiresAt || quote.quoteExpiresAt;
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() >= new Date(now).getTime();
}

/**
 * Whether `actual` is within +/- `tolerancePercent` of `quoted`.
 */
function isWithinTolerance(actual, quoted, tolerancePercent = getTolerancePercent()) {
  const q = Number(quoted);
  const a = Number(actual);
  if (!Number.isFinite(q) || q <= 0 || !Number.isFinite(a)) return false;
  const tolerance = Number.isFinite(Number(tolerancePercent))
    ? Number(tolerancePercent)
    : getTolerancePercent();
  const diffPct = (Math.abs(a - q) / q) * 100;
  return diffPct <= tolerance;
}

function findQuote(intent, assetCode) {
  if (!intent || !Array.isArray(intent.quotes)) return null;
  const asset = normalizeCurrency(assetCode);
  return (
    intent.quotes.find((quote) => normalizeCurrency(quote.assetCode) === asset) || null
  );
}

/**
 * Resolve the amount credited toward the fee currency and the exchange rate
 * for one payment operation.
 *
 * @param {object} params
 * @param {string} params.assetCode
 * @param {number} params.amount
 * @param {string} params.feeCurrency
 * @param {object|null} [params.intent] PaymentIntent with quotes
 * @param {Date} [params.now]
 * @param {number} [params.tolerancePercent]
 */
async function resolvePaymentCredit({
  assetCode,
  amount,
  feeCurrency,
  intent = null,
  now = new Date(),
  tolerancePercent,
}) {
  const asset = normalizeCurrency(assetCode);
  const feeCur = normalizeCurrency(feeCurrency || 'XLM');
  const numericAmount = Number(amount);

  const result = {
    feeCurrency: feeCur,
    creditedAmount: null,
    creditedFiatAmount: null,
    exchangeRate: null,
    rateSource: null,
    rateLocked: false,
    quoteExpiresAt: null,
    quoteMatched: false,
    withinQuoteTolerance: null,
  };

  if (!Number.isFinite(numericAmount) || numericAmount < 0) return result;

  if (asset === feeCur) {
    const credited = round7(numericAmount);
    result.creditedAmount = credited;
    result.creditedFiatAmount = isFiat(feeCur) ? credited : null;
    result.exchangeRate = 1;
    result.rateSource = 'same_asset';
    return result;
  }

  const quote = findQuote(intent, asset);
  if (quote && isQuoteValid(quote, now)) {
    const rate = Number(quote.rate);
    if (Number.isFinite(rate) && rate > 0) {
      const credited = round7(new Decimal(numericAmount).times(rate).toNumber());
      result.creditedAmount = credited;
      result.creditedFiatAmount = isFiat(feeCur) ? credited : null;
      result.exchangeRate = rate;
      result.rateSource = quote.rateSource || 'locked_quote';
      result.rateLocked = true;
      result.quoteExpiresAt = quote.expiresAt || intent.quoteExpiresAt || null;
      result.quoteMatched = true;
      result.withinQuoteTolerance = isWithinTolerance(
        numericAmount,
        quote.amount,
        tolerancePercent,
      );
      return result;
    }
  }

  // Quote missing or expired: use the receipt-time rate.
  const conv = await getConversionRate(feeCur, asset);
  if (conv) {
    const credited = round7(new Decimal(numericAmount).times(conv.rate).toNumber());
    result.creditedAmount = credited;
    result.creditedFiatAmount = isFiat(feeCur) ? credited : null;
    result.exchangeRate = conv.rate;
    result.rateSource = conv.rateSource;
    result.rateLocked = false;
    if (quote) {
      result.quoteExpiresAt = quote.expiresAt || intent.quoteExpiresAt || null;
    }
  }

  return result;
}

module.exports = {
  CRYPTO_ASSETS,
  normalizeCurrency,
  isValidFeeCurrency,
  isFiat,
  getQuoteTtlMs,
  getTolerancePercent,
  getConversionRate,
  computeAssetAmount,
  quoteAssetsForSchool,
  buildIntentQuotes,
  isQuoteValid,
  isWithinTolerance,
  findQuote,
  resolvePaymentCredit,
};
