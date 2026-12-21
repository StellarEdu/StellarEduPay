import i18n from "../i18n";

/**
 * Maps backend API error codes to human-readable messages for display in the UI.
 * Falls back to the raw message if no mapping exists.
 *
 * @param {string} code - The error code from the API response.
 * @param {string} [fallback] - Raw message to use if no mapping is found.
 * @returns {string} Human-readable error message.
 */

const ERROR_MESSAGES = {
  // Student errors
  DUPLICATE_STUDENT:           "A student with this ID already exists.",
  DUPLICATE_STUDENT_ID:        "A student with this ID already exists. Please use a different student ID.",
  STUDENT_NOT_FOUND:           "Student not found. Please check the ID and try again.",
  STUDENT_ID_GENERATION_FAILED:"Could not generate a student ID. Please try again.",
  STUDENT_PREVIOUSLY_DELETED:  "This student was previously deleted and cannot be re-registered.",
  STUDENT_QUOTA_EXCEEDED:      "Your school has reached its student limit. Upgrade your plan to add more students.",
  EXPORT_TOO_LARGE:            "This export is too large. Narrow your filters (for example, a smaller date range) and try again.",
  NO_FEE_STRUCTURE:            "No fee structure found for this class. Please set one up first.",
  NO_SCHOOL_PAYMENT:           "No school payment was found for this transaction.",
  INVALID_ADJUSTMENT:          "The adjustment is not valid. Please check the amount and try again.",

  // Payment errors
  SYNC_IN_PROGRESS:            "A sync is already in progress. Please wait and try again.",
  DUPLICATE_TX:                "This transaction has already been recorded.",
  TX_FAILED:                   "The transaction failed on the Stellar network.",
  MISSING_MEMO:                "The transaction is missing the required student ID memo.",
  INVALID_DESTINATION:         "The transaction was sent to the wrong wallet address.",
  UNSUPPORTED_ASSET:           "Payment was made in an unsupported asset.",
  AMOUNT_TOO_LOW:              "Payment amount is below the minimum allowed.",
  AMOUNT_TOO_HIGH:             "Payment amount exceeds the maximum allowed.",
  UNDERPAID:                   "Payment amount is less than the required fee.",
  PAYMENT_LOCKED:              "This payment is currently being processed. Please wait.",
  INTENT_EXPIRED:              "The payment session has expired. Please start again.",
  INVALID_FEE_CATEGORY:        "Invalid fee category specified.",
  MEMO_ALLOCATION_FAILED:      "Could not allocate a memo for this payment. Please try again.",

  // School errors
  DUPLICATE_SCHOOL:            "A school with this name or slug already exists.",
  SCHOOL_INACTIVE:             "This school account is inactive.",
  MISSING_SCHOOL_CONTEXT:      "School context is missing. Please log in again.",

  // Fee errors
  DUPLICATE_FEE_STRUCTURE:     "A fee structure for this class already exists.",
  DUPLICATE_RULE:              "This adjustment rule already exists.",

  // Auth errors
  INVALID_CREDENTIALS:         "Incorrect email or password.",
  INVALID_TOKEN:               "Your session is invalid. Please log in again.",
  INVALID_AUTH_TOKEN:          "Your session is invalid. Please log in again.",
  INVALID_REFRESH_TOKEN:       "Your session has expired. Please log in again.",
  MISSING_AUTH_TOKEN:          "Authentication required. Please log in.",
  MISSING_REFRESH_TOKEN:       "Session token missing. Please log in again.",
  INSUFFICIENT_ROLE:           "You do not have permission to perform this action.",
  MFA_ENROLLMENT_REQUIRED:     "Two-factor authentication must be set up before you can continue. Redirecting you to MFA setup.",
  MFA_RATE_LIMITED:            "Too many two-factor authentication attempts. Please wait a moment and try again.",
  ADMIN_LOGIN_DISABLED:        "Administrator login is currently disabled. Please contact support.",
  PASSWORD_REUSED:             "You cannot reuse a previous password. Please choose a different password.",
  SESSION_EXPIRED:             "Your session has expired. Please log in again.",
  TOKEN_STORE_UNAVAILABLE:     "The session store is temporarily unavailable. Please try again shortly.",
  AUTH_MISCONFIGURED:          "Authentication is misconfigured. Please contact support.",

  // Dispute errors
  DISPUTE_ALREADY_EXISTS:      "A dispute for this transaction already exists.",
  INVALID_TRANSITION:          "This dispute cannot be moved to the requested status.",
  EVIDENCE_LIMIT_REACHED:      "The evidence limit for this dispute has been reached. Remove an item or contact support.",

  // Validation errors
  VALIDATION_ERROR:            "Some fields are invalid. Please check your input.",
  INVALID_INPUT:               "Some of the submitted input is not valid. Please check your input and try again.",
  INVALID_AMOUNT:              "The amount entered is not valid.",
  INVALID_STELLAR_ADDRESS:     "The Stellar address is not valid.",
  INVALID_WEBHOOK_URL:         "The webhook URL is not valid.",
  INVALID_TIMEZONE:            "The timezone specified is not valid.",
  INVALID_MEMO_FORMAT:         "The memo format is not valid.",
  INVALID_HASH_FORMAT:         "The transaction hash format is not valid.",
  INVALID_HASH_LENGTH:         "The transaction hash length is not valid.",
  INVALID_HASH_TYPE:           "The transaction hash type is not valid.",
  INVALID_DATE_FORMAT:         "The date format is not valid.",
  INVALID_SUSPICIOUS_PAYMENT_MULTIPLIER: "The suspicious payment multiplier value is not valid.",
  MISSING_HASH:                "A transaction hash is required.",
  MISSING_IDEMPOTENCY_KEY:     "An idempotency key is required for this request.",
  CSV_INVALID_FORMAT:          "The CSV file format is not valid.",
  CSV_TOO_MANY_ROWS:           "The CSV file contains too many rows.",
  CSV_TOO_LARGE:               "The CSV file is too large to process.",

  // Stellar / Horizon errors
  // These codes are surfaced by the backend or by parseStellarError() in
  // stellarErrors.js — all user-facing text for Stellar failures lives here so
  // every component shows identical wording for the same underlying failure.
  STELLAR_NETWORK_ERROR:       "The Stellar network is currently unavailable. Please try again later.",
  HORIZON_UNREACHABLE:         "The Stellar network is temporarily unavailable. Please check the network status and try again later.",
  HORIZON_UNAVAILABLE:         "The Stellar network is temporarily unavailable. Please check the network status and try again later.",
  SEP10_CHALLENGE_INVALID:     "The Stellar authentication challenge is invalid or expired. Please try signing in again.",
  // Horizon result codes (lowercase, as returned by the Stellar SDK)
  tx_insufficient_fee:         "The Stellar network is congested and rejected the transaction fee. Please try again in a few minutes or use a higher transaction fee.",
  op_underfunded:              "Insufficient XLM balance. Please fund your wallet with enough XLM to cover the payment and transaction fee.",

  // Rate limiting / system errors
  RATE_LIMIT_EXCEEDED:         "Too many requests. Please slow down and try again.",
  IP_BLOCKED:                  "Your IP address has been temporarily blocked.",
  QUEUE_FULL:                  "The processing queue is full. Please try again shortly.",
  STREAM_LIMIT_EXCEEDED:       "Too many concurrent streams are open. Please close some and try again.",
  NOT_FOUND:                   "The requested resource was not found.",
  INTERNAL_ERROR:              "An unexpected error occurred. Please try again.",
  SERVICE_UNAVAILABLE:         "The service is temporarily unavailable. Please try again later.",
  REQUEST_TIMEOUT:             "The request timed out. Please try again.",
  PROCESSING_ERROR:            "An error occurred while processing your request.",
  MAX_RETRIES_EXCEEDED:        "Maximum retry attempts exceeded. Please try again later.",
  CONFLICT:                    "A conflict occurred with the current state. Please refresh and try again.",
  INVALID_LOG_LEVEL:           "The log level specified is not valid.",
  NO_PAYMENT_OPERATIONS:       "No payment operations were found in this transaction.",
  DEDUP_ERROR:                 "A duplicate request was detected.",
  NETWORK_ERROR:               "A network error occurred. Please check your connection.",
};

/**
 * Resolves a locale key to a translated string.
 *
 * Returns the active-language translation when the key exists (falling back to
 * English via i18next), or the provided English fallback when the key itself is
 * missing. Used for non-React code paths (e.g. utils); components should use
 * `useTranslation()` instead.
 *
 * @param {string} key - i18n key, e.g. "errors.DUPLICATE_STUDENT".
 * @param {string} enFallback - English fallback text if the key is absent.
 * @returns {string} Translated string.
 */
export function tr(key, enFallback) {
  const resolved = i18n.t(key);
  return typeof resolved === "string" && resolved !== key ? resolved : enFallback;
}

/**
 * Returns a human-readable message for the given error code.
 * Falls back to the raw message string, or a generic error if neither is available.
 */
export function getErrorMessage(code, fallback) {
  // Resolve through the i18n key first so codes that exist only in the locale
  // files (issue #1830 catalog) are localised, then the legacy English map.
  if (code) {
    const message = tr(`errors.${code}`, ERROR_MESSAGES[code]);
    if (message) return message;
  }
  if (fallback && typeof fallback === "string" && fallback.trim()) return fallback;
  return tr("errors.UNKNOWN", "An unexpected error occurred. Please try again.");
}

/**
 * Codes that require the user to take a specific action, mapped to the
 * guidance shown alongside the error message.
 */
export const ERROR_ACTIONS = {
  MFA_ENROLLMENT_REQUIRED: {
    action: "redirect",
    target: "/mfa-setup",
    label: "Set up two-factor authentication",
  },
  PASSWORD_REUSED: {
    action: "prompt",
    field: "password",
    label: "Choose a different password",
  },
  STUDENT_QUOTA_EXCEEDED: {
    action: "upgrade",
    target: "/settings/billing",
    label: "Upgrade your plan",
  },
  EXPORT_TOO_LARGE: {
    action: "narrow-filter",
    label: "Narrow your filters",
  },
};

/**
 * Returns the action metadata for a code that requires user action, or null
 * when the code needs no special handling.
 *
 * @param {string} code - The error code from the API response.
 * @returns {{action: string, label: string, target?: string, field?: string}|null}
 */
export function getErrorAction(code) {
  if (!code) return null;
  return ERROR_ACTIONS[code] || null;
}

/**
 * Applies targeted handling for codes that require the user to act.
 * Currently redirects to /mfa-setup on MFA_ENROLLMENT_REQUIRED when a
 * navigation function is supplied. Returns true when an action was taken.
 *
 * @param {string} code - The error code from the API response.
 * @param {{navigate?: Function}} [options] - Optional navigation hook.
 * @returns {boolean} Whether targeted handling was performed.
 */
export function handleErrorAction(code, options = {}) {
  const action = getErrorAction(code);
  if (!action) return false;
  if (action.action === "redirect" && typeof options.navigate === "function") {
    options.navigate(action.target);
    return true;
  }
  return false;
}

export default ERROR_MESSAGES;
