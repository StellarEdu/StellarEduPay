/**
 * Step-up re-authentication coordinator (#2171).
 *
 * Sensitive endpoints (webhook URL/secret changes, wallet rotation, refund
 * approval) answer 401 with code STEP_UP_REQUIRED when the user has not
 * re-confirmed their identity in the last few minutes. That 401 is not an
 * expired session, so it must not trigger a token refresh or a logout.
 *
 * Instead the axios interceptor:
 *   1. asks the registered prompt (StepUpPrompt, mounted in _app) for the
 *      user's password and optional TOTP code,
 *   2. exchanges them at POST /auth/step-up for a short-lived step-up token,
 *   3. replays the original request once with an `X-Step-Up` header.
 *
 * Cancelling the prompt rejects with the original error, so callers show the
 * STEP_UP_REQUIRED message as usual. Concurrent step-up requests share one
 * prompt.
 */

export const STEP_UP_REQUIRED = "STEP_UP_REQUIRED";
export const STEP_UP_HEADER = "X-Step-Up";

let promptHandler = null;
let inFlight = null;

/**
 * Register the UI that collects credentials.
 * @param {(ctx: { error?: string }) => Promise<{ password: string, mfaCode?: string } | null>} fn
 *   resolves with credentials, or null when the user cancels
 * @returns {() => void} unregister
 */
export function registerStepUpPrompt(fn) {
  promptHandler = fn;
  return () => {
    if (promptHandler === fn) promptHandler = null;
  };
}

/** True for a 401 whose body says a step-up is required. */
export function isStepUpRequired(error) {
  return (
    error?.response?.status === 401 &&
    error?.response?.data?.code === STEP_UP_REQUIRED
  );
}

// Ask for credentials until the step-up succeeds or the user cancels. A wrong
// password shows the server message in the prompt and asks again.
async function obtainStepUpToken(requestStepUp) {
  let lastError;
  for (;;) {
    const credentials = await promptHandler({ error: lastError });
    if (!credentials) return null;
    try {
      const res = await requestStepUp(credentials);
      return res?.data?.stepUpToken || null;
    } catch (err) {
      const code = err?.response?.data?.code;
      // Locked out or the lockout store is down: retrying here cannot help.
      if (err?.response?.status === 429 || code === "STEP_UP_UNAVAILABLE") throw err;
      lastError = code || "STEP_UP_FAILED";
    }
  }
}

/**
 * Build the axios rejection handler.
 * @param {{ requestStepUp: (creds) => Promise, retry: (config) => Promise }} deps
 *   requestStepUp posts to /auth/step-up; retry replays a request config
 * @returns {(error) => Promise | null} a promise when it handled the error,
 *   or null when the error is not a step-up challenge it can answer
 */
export function createStepUpHandler({ requestStepUp, retry }) {
  return function onStepUpRequired(error) {
    const original = error?.config;
    if (!isStepUpRequired(error) || !original || original._stepUpRetried || !promptHandler) {
      return null;
    }
    original._stepUpRetried = true;

    if (!inFlight) {
      inFlight = obtainStepUpToken(requestStepUp).finally(() => {
        inFlight = null;
      });
    }

    return inFlight.then((token) => {
      if (!token) return Promise.reject(error);
      if (original.headers && typeof original.headers.set === "function") {
        original.headers.set(STEP_UP_HEADER, token); // axios AxiosHeaders
      } else {
        original.headers = { ...(original.headers || {}), [STEP_UP_HEADER]: token };
      }
      return retry(original);
    });
  };
}
