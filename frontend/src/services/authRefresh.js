/**
 * Single-flight access-token refresh coordinator for the axios response
 * interceptor.
 *
 * On a 401 the original request is held while the access token is refreshed
 * exactly once, then replayed. Any other requests that 401 while that refresh is
 * in flight are queued and replayed together when it resolves — so a burst of
 * concurrent 401s triggers exactly one call to the refresh endpoint, never one
 * per request. If the refresh itself fails the queued requests are rejected and
 * the caller is sent to the login screen.
 *
 * The factory takes its side effects as dependencies so it can be unit-tested
 * without a live network or a browser:
 *   - refresh()          -> Promise   performs POST /auth/refresh (sets cookies)
 *   - retry(config)      -> Promise   replays the original request
 *   - redirectToLogin()  -> void      navigates to /login (only on refresh fail)
 *   - isAuthUrl(url)     -> boolean   true for auth endpoints (never refreshed)
 */
const LOCK_NAME = "auth-refresh";
const LAST_REFRESH_KEY = "auth:lastRefreshAt";
const CHANNEL_NAME = "auth-refresh";
const LEADER_TIMEOUT_MS = 5000;

function getStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function readLastRefreshAt() {
  const storage = getStorage();
  if (!storage) return 0;
  try {
    const value = Number(storage.getItem(LAST_REFRESH_KEY));
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

function writeLastRefreshAt(timestamp) {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(LAST_REFRESH_KEY, String(timestamp));
  } catch {
    // Storage may be unavailable (private mode, quota); cross-tab coordination
    // degrades gracefully to per-tab behaviour.
  }
}

/**
 * Run `task` while holding a cross-tab lock. Uses navigator.locks when
 * available, otherwise falls back to a BroadcastChannel-based leader election.
 */
async function withCrossTabLock(task) {
  if (typeof navigator !== "undefined" && navigator.locks?.request) {
    return navigator.locks.request(LOCK_NAME, () => task());
  }

  if (typeof BroadcastChannel === "undefined") {
    return task();
  }

  // Fallback: elect a leader over a BroadcastChannel. The first tab to claim
  // leadership runs the task; others wait for the leader's completion signal
  // (or time out and run the task themselves).
  const channel = new BroadcastChannel(CHANNEL_NAME);
  const tabId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let isLeader = false;
      let timer = null;

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        channel.close();
        fn(value);
      };

      channel.onmessage = (event) => {
        const msg = event.data || {};
        if (msg.type === "leader-claim" && msg.tabId !== tabId && !isLeader) {
          // Another tab is already leading; wait for it to finish.
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => finish(resolve, undefined), LEADER_TIMEOUT_MS);
        } else if (msg.type === "leader-done" && msg.tabId !== tabId && !isLeader) {
          finish(resolve, undefined);
        }
      };

      // Announce intent to lead; if nobody objects we proceed.
      channel.postMessage({ type: "leader-claim", tabId });
      timer = setTimeout(async () => {
        if (settled) return;
        isLeader = true;
        try {
          const result = await task();
          channel.postMessage({ type: "leader-done", tabId });
          finish(resolve, result);
        } catch (err) {
          channel.postMessage({ type: "leader-done", tabId });
          finish(reject, err);
        }
      }, 50);
    });
  } catch (err) {
    channel.close();
    throw err;
  }
}

export function createRefreshHandler({ refresh, retry, redirectToLogin, isAuthUrl }) {
  let isRefreshing = false;
  // Requests parked while a refresh is in flight. Each entry resolves when the
  // refresh succeeds (replay) or rejects when it fails (give up).
  let waiters = [];

  function settleWaiters(error) {
    const pending = waiters;
    waiters = [];
    for (const { resolve, reject } of pending) {
      if (error) reject(error);
      else resolve();
    }
  }

  function waitForRefresh() {
    return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  }

  return async function onRejected(error) {
    const original = error?.config;
    const status = error?.response?.status;

    // Only act on a retryable 401. Anything else (other status, no config, a
    // request we already retried, or an auth endpoint itself) passes through so
    // a failed refresh can't recurse into another refresh.
    if (status !== 401 || !original || original._retry || isAuthUrl(original.url || "")) {
      return Promise.reject(error);
    }

    // #2171: a step-up challenge means the session is valid but the action
    // needs a fresh password confirmation. Refreshing cannot satisfy it, and a
    // failed refresh would wrongly log the user out.
    if (error?.response?.data?.code === "STEP_UP_REQUIRED") {
      return Promise.reject(error);
    }

    original._retry = true;

    // A refresh is already running — park this request and replay it after.
    if (isRefreshing) {
      try {
        await waitForRefresh();
      } catch {
        // Refresh failed; surface the original 401 (the refresher already
        // handled redirecting to login).
        return Promise.reject(error);
      }
      return retry(original);
    }

    // This request owns the refresh.
    isRefreshing = true;
    const startedAt = Date.now();
    try {
      await withCrossTabLock(async () => {
        // Another tab may have refreshed while we waited for the lock. If so,
        // skip the network call and reuse the fresh token.
        if (readLastRefreshAt() > startedAt) {
          return;
        }
        await refresh();
        writeLastRefreshAt(Date.now());
      });
      isRefreshing = false;
      settleWaiters(); // release everyone parked behind us
      return retry(original);
    } catch (refreshError) {
      isRefreshing = false;
      settleWaiters(refreshError); // reject everyone parked behind us
      redirectToLogin();
      return Promise.reject(refreshError);
    }
  };
}
