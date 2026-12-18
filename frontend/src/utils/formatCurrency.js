const CRYPTO_CURRENCIES = new Set(["XLM", "USDC"]);

/**
 * Formats a numeric amount as a localized currency string.
 *
 * @param {number} amount
 * @param {string|null|undefined} localCurrency - ISO 4217 currency code (e.g. "USD") or Stellar asset code ("XLM", "USDC")
 * @param {string|undefined} locale - BCP-47 locale tag
 * @returns {string}
 */
export function formatCurrency(amount, localCurrency, locale) {
  if (!localCurrency) {
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 7 }).format(amount);
  }
  if (!CRYPTO_CURRENCIES.has(String(localCurrency).toUpperCase())) {
    try {
      return new Intl.NumberFormat(locale, {
        style: "currency",
        currency: localCurrency,
      }).format(amount);
    } catch {
      // Fall through to number + code formatting for non-ISO currency codes.
    }
  }
  const num = new Intl.NumberFormat(locale, { maximumFractionDigits: 7 }).format(amount);
  return `${num} ${localCurrency}`;
}
