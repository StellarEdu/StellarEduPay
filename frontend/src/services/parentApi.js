import axios from "axios";
import { API_BASE_URL } from "../config/apiBase";

// #1637 — API client for the parent portal. Deliberately separate from
// services/api.js: parents have no staff session, so this client sends no
// X-School-ID header and must never trigger the staff
// refresh-then-redirect-to-/login flow on a 401.
//
// #2186 — the parent is authenticated by the HttpOnly session cookie (scoped
// to /api/parent) that POST /parent/session sets. No token is kept in
// script-readable storage any more.
const LEGACY_TOKEN_KEY = "parentPortalToken";
const DEVICE_KEY = "parentPortalDeviceId";

// Remove the long-lived token that older builds persisted in sessionStorage.
export function clearLegacyParentToken() {
  try {
    sessionStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    // storage unavailable — nothing to clear
  }
}

function randomId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Opaque per-browser identifier the school can use to revoke just this device.
// It is not a credential, so localStorage is fine.
export function getDeviceId() {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) {
      id = randomId();
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch {
    return randomId();
  }
}

export function createParentApi() {
  return axios.create({
    baseURL: API_BASE_URL,
    timeout: 15000,
    withCredentials: true,
  });
}

// Exchange the magic-link token for the HttpOnly session cookie.
export async function exchangeParentToken(token) {
  const { data } = await createParentApi().post("/parent/session", {
    token,
    deviceId: getDeviceId(),
  });
  return data;
}
