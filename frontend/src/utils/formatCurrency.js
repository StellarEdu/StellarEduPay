/**
 * Formats a numeric amount as a localized currency string.
 *
 * @param {number} amount
 * @param {string|null|undefined} localCurrency - ISO 4217 currency code (e.g. "USD")
 * @returns {string}
 */
export function formatCurrency(amount, localCurrency) {
  if (!localCurrency) return `${amount}`;
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: localCurrency,
    }).format(amount);
  } catch {
    return `${amount} ${localCurrency}`;
  }
}

// Stellar assets (XLM, USDC, ...) are not ISO 4217 currencies, so Intl cannot
// format them. They carry up to 7 decimals (1 stroop = 0.0000001).
const STELLAR_ASSETS = new Set(["XLM", "USDC", "EURC", "AQUA", "yXLM"]);

/**
 * Formats a plan amount in the plan's own currency: Stellar assets get up to
 * 7 trimmed decimals, fiat currencies use Intl minor units.
 *
 * @param {number} amount
 * @param {string|null|undefined} currency
 * @returns {string}
 */
export function formatPlanAmount(amount, currency) {
  const value = Number(amount) || 0;
  const code = (currency || "XLM").toUpperCase();

  if (STELLAR_ASSETS.has(code)) {
    const formatted = value
      .toFixed(7)
      .replace(/\.?0+$/, "")
      .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return `${formatted} ${code}`;
  }

  return formatCurrency(value, code);
}
