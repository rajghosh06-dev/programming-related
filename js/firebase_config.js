/**
 * Shared Firebase Configuration & Connection Provider
 * Centralizes Firebase app, Auth, and RTDB lifecycle and provides a strict
 * fail-closed test-mode endpoint guard to prevent accidental production traffic.
 */

import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getDatabase } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";
import { getAuth, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";

/**
 * Trusted production Firebase configuration (restored from published baseline).
 * Public client web configuration for Google Firebase Authentication & RTDB.
 */
export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyCy4LwKFU3RuofKOFZEiFpmwXyy56h7tGw",
  authDomain: "programming-related-web.firebaseapp.com",
  databaseURL: "https://programming-related-web-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "programming-related-web",
  storageBucket: "programming-related-web.firebasestorage.app",
  messagingSenderId: "142278624199",
  appId: "1:142278624199:web:3f284c8ab2e885f5b90fe2"
};

export const PROD_FIREBASE_CONFIG = FIREBASE_CONFIG;
export const DEFAULT_RTDB_EMULATOR_PORT = "9000";
export const ALLOWED_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Checks whether test mode is active across Browser or Node.js environments.
 * @returns {boolean}
 */
export function isTestModeActive() {
  if (typeof window !== "undefined") {
    return (
      window.__PR_TEST_MODE === true ||
      Boolean(window.__PR_FIREBASE_TEST_CONFIG) ||
      Boolean(window.__PR_FIREBASE_AUTH_EMULATOR_URL)
    );
  }
  return (
    (typeof process !== "undefined" && process.env.NODE_ENV === "test") ||
    (typeof globalThis !== "undefined" && (
      globalThis.__PR_TEST_MODE === true ||
      Boolean(globalThis.__PR_FIREBASE_TEST_CONFIG) ||
      Boolean(globalThis.__PR_FIREBASE_AUTH_EMULATOR_URL)
    ))
  );
}

/**
 * Checks if forced offline mode is enabled (for isolated testing).
 * @returns {boolean}
 */
export function isForcedOffline() {
  return Boolean(
    (typeof window !== "undefined" && window.__PR_FORCE_OFFLINE) ||
    (typeof globalThis !== "undefined" && globalThis.__PR_FORCE_OFFLINE)
  );
}

function getGlobalConfigObject() {
  return typeof window !== "undefined" ? window : globalThis;
}

/**
 * Shared validator for HTTP loopback emulator endpoints.
 * Ensures plain HTTP, exact loopback host, non-production domain, and port constraints.
 * @param {string} url
 * @param {{label: string, emptyMessage: string, domainErrorPrefix: string, disallowedDomains: string[], requiredPort?: string}} opts
 * @returns {boolean}
 */
function validateLoopbackEmulatorUrl(url, opts) {
  if (!url || typeof url !== "string") {
    throw new Error(opts.emptyMessage);
  }
  const lower = url.toLowerCase();
  for (const dom of opts.disallowedDomains) {
    if (lower.includes(dom)) {
      throw new Error(`${opts.domainErrorPrefix}: "${url}".`);
    }
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch (err) {
    throw new Error(`[SECURITY FATAL] Malformed ${opts.label} URL: "${url}". ${err.message}`);
  }

  if (parsed.protocol !== "http:") {
    throw new Error(`[SECURITY FATAL] Disallowed protocol "${parsed.protocol}" for ${opts.label} endpoint. Expected "http:".`);
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(`[SECURITY FATAL] Disallowed host "${hostname}" for ${opts.label} endpoint. Must be exact loopback.`);
  }

  const port = parsed.port;
  if (opts.requiredPort) {
    if (!port || port !== opts.requiredPort) {
      throw new Error(`[SECURITY FATAL] Disallowed port "${port}" for ${opts.label} emulator endpoint. Expected "${opts.requiredPort}".`);
    }
  } else if (!port) {
    throw new Error(`[SECURITY FATAL] Explicit port required for ${opts.label} emulator endpoint: "${url}".`);
  }

  return true;
}

/**
 * Strict test-mode endpoint validator.
 * In test mode, strictly disallows production domains and verifies that any
 * declared local endpoint uses plain HTTP, an exact loopback host, and port 9000.
 *
 * @param {string} url
 * @returns {boolean}
 */
export function validateDatabaseEndpoint(url) {
  if (!url || typeof url !== "string") {
    throw new Error("[SECURITY FATAL] Firebase databaseURL must be a non-empty string.");
  }

  // Production runtime allows the verified production databaseURL
  if (!isTestModeActive()) {
    return true;
  }

  return validateLoopbackEmulatorUrl(url, {
    label: "RTDB",
    emptyMessage: "[SECURITY FATAL] Firebase databaseURL must be a non-empty string.",
    domainErrorPrefix: "[SECURITY FATAL] Production Firebase domain reached in test mode",
    disallowedDomains: ["firebasedatabase.app", "firebaseio.com", "firebaseapp.com"],
    requiredPort: DEFAULT_RTDB_EMULATOR_PORT
  });
}

/**
 * Validates Auth Emulator URL in test mode (must be plain HTTP loopback with explicit port).
 * @param {string} url
 * @returns {boolean}
 */
export function validateAuthEmulatorEndpoint(url) {
  return validateLoopbackEmulatorUrl(url, {
    label: "Auth",
    emptyMessage: "[SECURITY FATAL] Auth emulator URL must be a non-empty string.",
    domainErrorPrefix: "[SECURITY FATAL] Production Auth domain reached in test mode",
    disallowedDomains: ["googleapis.com", "firebaseapp.com", "firebasedatabase.app", "firebaseio.com"]
  });
}

/**
 * Returns active Firebase configuration (test or production).
 * In test mode, fails closed unless BOTH RTDB and Auth loopback emulator URLs are explicitly provided.
 * @returns {object}
 */
export function getActiveFirebaseConfig() {
  const globalObj = getGlobalConfigObject();

  if (isTestModeActive()) {
    const testCfg = globalObj.__PR_FIREBASE_TEST_CONFIG;
    if (!testCfg || typeof testCfg !== "object" || !testCfg.databaseURL) {
      throw new Error("[SECURITY FATAL] Test mode requires explicit RTDB emulator config (__PR_FIREBASE_TEST_CONFIG.databaseURL). Initialization blocked.");
    }
    const authEmulatorUrl = globalObj.__PR_FIREBASE_AUTH_EMULATOR_URL;
    if (!authEmulatorUrl || typeof authEmulatorUrl !== "string") {
      throw new Error("[SECURITY FATAL] Test mode requires explicit Auth emulator URL (__PR_FIREBASE_AUTH_EMULATOR_URL). Initialization blocked.");
    }

    validateDatabaseEndpoint(testCfg.databaseURL);
    validateAuthEmulatorEndpoint(authEmulatorUrl);

    if (testCfg.projectId === FIREBASE_CONFIG.projectId || testCfg.apiKey === FIREBASE_CONFIG.apiKey) {
      throw new Error("[SECURITY FATAL] Production Firebase identifiers cannot be used in test mode.");
    }
    if (typeof testCfg.authDomain === "string" && (testCfg.authDomain.includes("firebaseapp.com") || testCfg.authDomain.includes("web.app"))) {
      throw new Error(`[SECURITY FATAL] Production authDomain "${testCfg.authDomain}" cannot be used in test mode.`);
    }

    return testCfg;
  }

  return FIREBASE_CONFIG;
}

let sharedApp = null;
let sharedDb = null;
let sharedAuth = null;

/**
 * Initializes or retrieves the single shared Firebase App instance.
 * @returns {object|null}
 */
export function getFirebaseApp() {
  if (isForcedOffline()) {
    return null;
  }
  if (sharedApp) return sharedApp;

  try {
    const config = getActiveFirebaseConfig();
    const defaultApp = getApps().find((a) => a && a.name === "[DEFAULT]");
    sharedApp = defaultApp || initializeApp(config);
  } catch (err) {
    if ((err.message && err.message.includes("[SECURITY FATAL]")) || isTestModeActive()) {
      throw err;
    }
    console.warn("[Firebase] App initialization warning:", err.message);
    return null;
  }

  return sharedApp;
}

/**
 * Initializes or retrieves the shared Firebase Realtime Database instance.
 * @returns {object|null}
 */
export function getFirebaseDatabase() {
  if (isForcedOffline()) {
    return null;
  }
  if (sharedDb) return sharedDb;

  try {
    const app = getFirebaseApp();
    if (!app) return null;
    if (isTestModeActive()) {
      getActiveFirebaseConfig();
    }
    sharedDb = getDatabase(app);
  } catch (err) {
    if ((err.message && err.message.includes("[SECURITY FATAL]")) || isTestModeActive()) {
      throw err;
    }
    console.warn("[Firebase] Database initialization warning:", err.message);
    return null;
  }

  return sharedDb;
}

/**
 * Initializes or retrieves the shared Firebase Authentication instance.
 * In test mode, fails closed if Auth emulator endpoint is absent or invalid and never falls back to production Auth.
 * @returns {object|null}
 */
export function getFirebaseAuth() {
  if (isForcedOffline()) {
    return null;
  }
  if (sharedAuth) return sharedAuth;

  try {
    const app = getFirebaseApp();
    if (!app) return null;

    const globalObj = getGlobalConfigObject();
    let authEmulatorUrl = null;
    if (isTestModeActive()) {
      getActiveFirebaseConfig();
      authEmulatorUrl = globalObj.__PR_FIREBASE_AUTH_EMULATOR_URL;
      validateAuthEmulatorEndpoint(authEmulatorUrl);
    }

    const authInst = getAuth(app);
    if (authEmulatorUrl) {
      connectAuthEmulator(authInst, authEmulatorUrl, { disableWarnings: true });
    }
    sharedAuth = authInst;
  } catch (err) {
    if ((err.message && err.message.includes("[SECURITY FATAL]")) || isTestModeActive()) {
      throw err;
    }
    console.warn("[Firebase] Auth initialization warning:", err.message);
    return null;
  }

  return sharedAuth;
}

/**
 * Returns non-sensitive emulator connection diagnostics for verification.
 */
export function getEmulatorDiagnostics() {
  let cfg = sharedApp ? sharedApp.options : null;
  let configError = null;
  if (!cfg) {
    try {
      cfg = getActiveFirebaseConfig();
    } catch (err) {
      configError = err.message;
    }
  }
  const repoInfo = sharedDb && sharedDb._repoInternal ? sharedDb._repoInternal.repoInfo_ : null;
  return {
    testModeActive: isTestModeActive(),
    configValid: !configError,
    configError,
    projectId: cfg ? cfg.projectId : null,
    databaseURL: cfg ? cfg.databaseURL : null,
    authEmulatorConfig: sharedAuth && sharedAuth.emulatorConfig ? {
      protocol: sharedAuth.emulatorConfig.protocol,
      host: sharedAuth.emulatorConfig.host,
      port: sharedAuth.emulatorConfig.port
    } : null,
    rtdbHost: repoInfo ? repoInfo.host : null,
    rtdbSecure: repoInfo ? repoInfo.secure : null,
    rtdbNamespace: repoInfo ? repoInfo.namespace : null
  };
}

/**
 * Resets cached instances (used in testing).
 */
export function resetFirebaseInstances() {
  sharedApp = null;
  sharedDb = null;
  sharedAuth = null;
}
