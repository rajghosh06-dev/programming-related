/**
 * CLI Authentication Subsystem & Hardened Anonymous-Auth + PBKDF2 Integration
 * Uses internal Firebase Anonymous Authentication (`signInAnonymously`) paired with
 * Web Crypto `PBKDF2-HMAC-SHA256` (600,000 iterations) verifiers and atomic RTDB
 * `/accounts/{profileId}` + `/authGrants/{anonUid}` + `/usernameMap/{usernameLower}` security rules.
 *
 * Notice: No Firebase Email/Password provider, personal emails, or synthetic emails are used.
 * Ordinary `/logout` removes `/authGrants/{anonUid}` and `/presence/{profileId}/{sessionId}`
 * while retaining the tab's reusable anonymous Firebase identity (`browserSessionPersistence`).
 */

import { getFirebaseDatabase, getFirebaseAuth } from './firebase_config.js';
import { ref, get, set, update, remove, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";
import {
  signInAnonymously,
  signOut,
  onAuthStateChanged,
  setPersistence,
  browserSessionPersistence
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";

export const SESSION_TTL_MS = 3 * 60 * 60 * 1000; // 3 Hours (10,800,000 ms)
export const DEFAULT_PBKDF2_ITERATIONS = 600000;
export const VALID_ROLES = new Set(["ADMIN", "USER"]);

// Volatile in-memory state only (never written to sessionStorage / localStorage)
let volatilePendingProof = null; // { anonUid, profileId, proof }
let volatilePendingGrantRefresh = null; // { anonUid, profileId, authVersion, proof }
let selfCredentialRotationState = { inProgress: false, profileId: null, expectedAuthVersion: null };

export function getSelfCredentialRotationState() {
  return selfCredentialRotationState;
}

// Per-tab BroadcastChannel duplicate-tab guard
const TAB_RUNTIME_ID = `tab_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
let activeTabChannel = null;
let ownedAnonUid = null;
let duplicateCheckDoneForUid = null;
let beforeUnloadBound = false;

function resetVolatileSecrets() {
  volatilePendingProof = null;
  volatilePendingGrantRefresh = null;
}

/**
 * Registers per-tab BroadcastChannel listener so a duplicated Chrome tab cloning
 * sessionStorage detects live ownership by the source tab without affecting F5 refresh.
 * @param {string} uid
 */
function registerLiveTabUidOwnership(uid) {
  if (!uid || typeof BroadcastChannel === "undefined") return;
  ownedAnonUid = uid;

  if (!activeTabChannel) {
    try {
      activeTabChannel = new BroadcastChannel("pr_tab_anon_uid_guard_v1");
      activeTabChannel.onmessage = (event) => {
        const msg = event && event.data;
        if (!msg || typeof msg !== "object") return;
        if (
          msg.type === "QUERY_UID_OWNER" &&
          msg.anonUid &&
          msg.anonUid === ownedAnonUid &&
          msg.requesterId !== TAB_RUNTIME_ID
        ) {
          try {
            activeTabChannel.postMessage({
              type: "CLAIM_UID_OWNER",
              anonUid: ownedAnonUid,
              ownerId: TAB_RUNTIME_ID
            });
          } catch (e) {}
        }
      };
    } catch (e) {
      activeTabChannel = null;
    }
  }

  if (!beforeUnloadBound && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    beforeUnloadBound = true;
    window.addEventListener("beforeunload", () => {
      ownedAnonUid = null;
      if (activeTabChannel) {
        try { activeTabChannel.close(); } catch (e) {}
        activeTabChannel = null;
      }
    });
  }
}

async function detectClonedTabCollision(uid) {
  if (!uid || typeof BroadcastChannel === "undefined") return false;
  if (duplicateCheckDoneForUid === uid) return false;

  return await new Promise((resolve) => {
    let settled = false;
    let probeChannel = null;
    const finish = (collision) => {
      if (settled) return;
      settled = true;
      if (probeChannel) {
        try { probeChannel.close(); } catch (e) {}
      }
      if (!collision) {
        duplicateCheckDoneForUid = uid;
        registerLiveTabUidOwnership(uid);
      }
      resolve(collision);
    };

    try {
      probeChannel = new BroadcastChannel("pr_tab_anon_uid_guard_v1");
      probeChannel.onmessage = (event) => {
        const msg = event && event.data;
        if (
          msg &&
          msg.type === "CLAIM_UID_OWNER" &&
          msg.anonUid === uid &&
          msg.ownerId &&
          msg.ownerId !== TAB_RUNTIME_ID
        ) {
          finish(true);
        }
      };
      probeChannel.postMessage({
        type: "QUERY_UID_OWNER",
        anonUid: uid,
        requesterId: TAB_RUNTIME_ID
      });
      setTimeout(() => finish(false), 35);
    } catch (e) {
      finish(false);
    }
  });
}

export function normalizeUsername(username) {
  if (typeof username !== "string") return "";
  return username.trim().toLowerCase();
}

export function isValidUsernameFormat(username) {
  if (typeof username !== "string") return false;
  const trimmed = username.trim();
  return /^[a-zA-Z0-9_-]{1,64}$/.test(trimmed);
}

export function isValidUidFormat(uid) {
  if (typeof uid !== "string") return false;
  const trimmed = uid.trim();
  if (trimmed.length < 6 || trimmed.length > 128) return false;
  return !/[.$#\[\]\/\s]/.test(trimmed);
}

export function usernameToProfileId(username) {
  const norm = normalizeUsername(username);
  if (!norm) return "";
  return `u_${norm.replace(/[^a-z0-9_-]/g, "_")}`;
}

export function isValidProfileIdFormat(profileId) {
  if (typeof profileId !== "string") return false;
  return /^[a-zA-Z0-9_-]{3,64}$/.test(profileId.trim());
}

/**
 * Purges legacy localStorage password vault entries from pre-Phase-3.3 builds.
 */
export function purgeLegacyLocalAuthStorage() {
  try {
    localStorage.removeItem("pwsh_auth_credentials_vault");
    localStorage.removeItem("pwsh_auth_whitelist_custom");
    if (typeof localStorage.length === "number" && typeof localStorage.key === "function") {
      const toRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith("vault_pwd_")) {
          toRemove.push(k);
        }
      }
      for (const k of toRemove) {
        localStorage.removeItem(k);
      }
    }
  } catch (e) {}
}

function getCryptoProvider() {
  const c = (typeof globalThis !== "undefined" && globalThis.crypto) ? globalThis.crypto : null;
  if (!c || !c.subtle || typeof c.getRandomValues !== "function") {
    throw new Error("Web Crypto API (PBKDF2-SHA256) is unavailable in this environment.");
  }
  return c;
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new Error("Invalid hexadecimal salt encoding.");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function generateRandomHex(byteLength = 16) {
  const c = getCryptoProvider();
  const buf = new Uint8Array(byteLength);
  c.getRandomValues(buf);
  return bytesToHex(buf);
}

export function generateTempPassword(length = 16) {
  const c = getCryptoProvider();
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*-_";
  const bytes = new Uint8Array(length * 2);
  let result = "";
  while (result.length < length) {
    c.getRandomValues(bytes);
    for (let i = 0; i < bytes.length && result.length < length; i++) {
      // Rejection sampling avoids modulo bias across the alphabet
      const limit = Math.floor(256 / alphabet.length) * alphabet.length;
      if (bytes[i] < limit) {
        result += alphabet[bytes[i] % alphabet.length];
      }
    }
  }
  return result;
}

/**
 * Derives a 256-bit hex credential verifier using Web Crypto PBKDF2-HMAC-SHA256 (600,000 iterations).
 * @param {string} password
 * @param {string} saltHex
 * @param {number} iterations
 * @returns {Promise<string>}
 */
export async function derivePasswordVerifier(password, saltHex, iterations = DEFAULT_PBKDF2_ITERATIONS) {
  if (typeof password !== "string" || password.length === 0) {
    throw new Error("Password cannot be empty.");
  }
  const c = getCryptoProvider();
  const enc = new TextEncoder();
  const saltBytes = hexToBytes(saltHex);
  const effectiveIterations = Math.max(310000, Number(iterations) || DEFAULT_PBKDF2_ITERATIONS);

  const keyMaterial = await c.subtle.importKey(
    "raw",
    enc.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const derivedBits = await c.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: saltBytes,
      iterations: effectiveIterations,
      hash: "SHA-256"
    },
    keyMaterial,
    256
  );
  return bytesToHex(new Uint8Array(derivedBits));
}

/**
 * Strips any undeclared keys so writes comply strictly with `/accounts/$profileId/public` ($other=false).
 */
function buildCleanPublicAccount(pub, overrides = {}) {
  return {
    profileId: pub.profileId,
    username: pub.username,
    usernameLower: pub.usernameLower,
    role: pub.role,
    active: pub.active === true,
    mustChangePassword: Boolean(pub.mustChangePassword),
    authVersion: Number(pub.authVersion),
    salt: pub.salt,
    iterations: Number(pub.iterations || DEFAULT_PBKDF2_ITERATIONS),
    ...overrides
  };
}

export function formatAuthError(code, fallbackMsg = "") {
  switch (code) {
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
    case "PERMISSION_DENIED":
    case "permission_denied":
      return "Invalid username or password.";
    case "auth/user-disabled":
      return "This account has been disabled by the administrator.";
    case "auth/network-request-failed":
      return "Network error while contacting authentication service.";
    case "auth/weak-password":
      return "Password is too weak. Use at least 8 characters.";
    default:
      return fallbackMsg || "Authentication operation failed.";
  }
}

/**
 * Waits for Firebase Auth persistence hydration on initial boot/refresh.
 * Handles duplicated-tab collision detection when BroadcastChannel reports a live peer tab.
 * @param {number} timeoutMs
 * @returns {Promise<{status: string, user: object|null, timedOut?: boolean, clonedDetached?: boolean, error?: string}>}
 */
export async function waitForAuthReady(timeoutMs = 6000) {
  const auth = getFirebaseAuth();
  if (!auth) {
    return {
      status: "unavailable",
      user: null,
      error: "Authentication service unavailable."
    };
  }

  try {
    if (typeof setPersistence === "function" && browserSessionPersistence) {
      await setPersistence(auth, browserSessionPersistence).catch(() => {});
    }
  } catch (e) {}

  const handleHydratedUser = async (user) => {
    if (user && user.uid) {
      const collision = await detectClonedTabCollision(user.uid);
      if (collision) {
        clearSession();
        resetVolatileSecrets();
        try { await signOut(auth); } catch (e) {}
        return { status: "ready", user: null, clonedDetached: true };
      }
      registerLiveTabUidOwnership(user.uid);
    }
    return { status: "ready", user: user || null };
  };

  if (auth.currentUser) {
    return await handleHydratedUser(auth.currentUser);
  }

  const rawResult = await new Promise((resolve) => {
    let settled = false;
    let unsubscribe = null;

    const cleanup = () => {
      if (typeof unsubscribe === "function") {
        const unsubFn = unsubscribe;
        unsubscribe = null;
        try { unsubFn(); } catch (e) {}
      }
    };

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        if (auth.currentUser) {
          resolve({ status: "ready", user: auth.currentUser });
        } else {
          resolve({
            status: "timeout",
            user: null,
            timedOut: true,
            error: `Authentication hydration timed out after ${timeoutMs}ms.`
          });
        }
      }
    }, timeoutMs);

    try {
      unsubscribe = onAuthStateChanged(auth, (user) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          cleanup();
          resolve({ status: "ready", user: user || null });
        }
      }, (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          cleanup();
          resolve({
            status: "error",
            user: auth.currentUser || null,
            error: (err && err.message) || "Failed to read Firebase Auth state."
          });
        }
      });

      if (settled) {
        cleanup();
      }
    } catch (e) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve({
          status: "error",
          user: auth.currentUser || null,
          error: (e && e.message) || "Failed to initialize Firebase Auth listener."
        });
      }
    }
  });

  if (rawResult.status === "ready" && rawResult.user) {
    return await handleHydratedUser(rawResult.user);
  }
  return rawResult;
}

/**
 * Ensures the current tab holds a reusable Firebase Anonymous Auth UID without
 * unnecessarily calling `signInAnonymously()` when a valid UID is already active.
 * @returns {Promise<{uid: string, reused: boolean}>}
 */
export async function ensureAnonymousIdentity() {
  const auth = getFirebaseAuth();
  if (!auth) {
    throw new Error("Authentication service unavailable.");
  }

  const ready = await waitForAuthReady(6000);
  if (ready.status === "ready" && ready.user && ready.user.uid) {
    registerLiveTabUidOwnership(ready.user.uid);
    return { uid: ready.user.uid, reused: true };
  }
  if (auth.currentUser && auth.currentUser.uid) {
    const collision = await detectClonedTabCollision(auth.currentUser.uid);
    if (!collision) {
      registerLiveTabUidOwnership(auth.currentUser.uid);
      return { uid: auth.currentUser.uid, reused: true };
    }
    try { await signOut(auth); } catch (e) {}
  }

  try {
    if (typeof setPersistence === "function" && browserSessionPersistence) {
      await setPersistence(auth, browserSessionPersistence).catch(() => {});
    }
  } catch (e) {}

  const cred = await signInAnonymously(auth);
  const uid = cred && cred.user ? cred.user.uid : null;
  if (!uid) {
    throw new Error("Anonymous authentication returned an empty UID.");
  }
  duplicateCheckDoneForUid = uid;
  registerLiveTabUidOwnership(uid);
  return { uid, reused: false };
}

/**
 * Validates the active grant `/authGrants/{anonUid}` and `/accounts/{profileId}/public`.
 * Used on boot/refresh rehydration. Enforces matching authVersion, active status, and 3-hour TTL.
 * @param {string} anonUid
 * @param {string|null} expectedUsername
 * @param {string|null} expectedProfileId
 * @returns {Promise<{valid: boolean, code?: string, error?: string, profile?: object}>}
 */
export async function validateUserProfile(anonUid, expectedUsername = null, expectedProfileId = null) {
  if (!anonUid) {
    return { valid: false, code: "auth/missing-uid", error: "Missing session identity." };
  }
  const db = getFirebaseDatabase();
  if (!db) {
    return { valid: false, code: "auth/db-unavailable", error: "Database service is unavailable." };
  }

  try {
    const [pidSnap, grantVerSnap, grantedAtSnap] = await Promise.all([
      get(ref(db, `authGrants/${anonUid}/profileId`)),
      get(ref(db, `authGrants/${anonUid}/authVersion`)),
      get(ref(db, `authGrants/${anonUid}/grantedAt`))
    ]);

    if (!pidSnap || !pidSnap.exists() || !pidSnap.val()) {
      return { valid: false, code: "auth/grant-missing", error: "No active session authorization grant." };
    }

    const profileId = String(pidSnap.val());
    if (expectedProfileId && profileId !== expectedProfileId) {
      return { valid: false, code: "auth/grant-profile-mismatch", error: "Session grant profile mismatch." };
    }

    const grantVersion = grantVerSnap && grantVerSnap.exists() ? Number(grantVerSnap.val()) : NaN;
    const grantedAt = grantedAtSnap && grantedAtSnap.exists() ? Number(grantedAtSnap.val()) : NaN;
    if (isNaN(grantedAt) || (Date.now() - grantedAt) >= SESSION_TTL_MS) {
      return { valid: false, code: "auth/grant-expired", error: "Session grant expired (3-hour maximum lifetime)." };
    }

    const pubSnap = await get(ref(db, `accounts/${profileId}/public`));
    if (!pubSnap || typeof pubSnap.exists !== "function" || !pubSnap.exists()) {
      return { valid: false, code: "auth/profile-missing", error: "Account is not provisioned or was removed." };
    }

    const pub = pubSnap.val();
    if (!pub || typeof pub !== "object") {
      return { valid: false, code: "auth/profile-invalid", error: "Invalid account profile record." };
    }
    if (pub.active !== true) {
      return { valid: false, code: "auth/account-inactive", error: "Account is disabled." };
    }
    if (Number(pub.authVersion) !== grantVersion) {
      return { valid: false, code: "auth/version-revoked", error: "Session invalidated by credential rotation." };
    }

    const profileUsername = typeof pub.username === "string" ? pub.username.trim() : "";
    if (!profileUsername || !isValidUsernameFormat(profileUsername)) {
      return { valid: false, code: "auth/profile-invalid-username", error: "Invalid username in account profile." };
    }
    if (expectedUsername && normalizeUsername(profileUsername) !== normalizeUsername(expectedUsername)) {
      return { valid: false, code: "auth/profile-mismatch", error: "Account username mismatch." };
    }
    if (!VALID_ROLES.has(pub.role)) {
      return { valid: false, code: "auth/profile-invalid-role", error: "Invalid role assignment on account profile." };
    }

    return {
      valid: true,
      profile: {
        uid: anonUid,
        profileId,
        username: profileUsername,
        role: pub.role,
        authVersion: Number(pub.authVersion),
        mustChangePassword: pub.mustChangePassword === true,
        grantedAt
      }
    };
  } catch (err) {
    return {
      valid: false,
      code: "auth/profile-read-failed",
      error: (err && err.message) || "Session authorization expired or denied."
    };
  }
}

/**
 * Signs a user in with username + password using internal anonymous Firebase Auth,
 * PBKDF2-SHA256 (600,000 iterations), and RTDB `/authGrants/{anonUid}` proof verification.
 * @param {string} username
 * @param {string} password
 * @returns {Promise<object>}
 */
export async function signInTerminalUser(username, password) {
  if (!isValidUsernameFormat(username)) {
    return { success: false, code: "auth/invalid-username", error: "Invalid username format." };
  }
  if (!password || typeof password !== "string") {
    return { success: false, code: "auth/empty-password", error: "Password cannot be empty." };
  }

  const normalized = normalizeUsername(username);
  const auth = getFirebaseAuth();
  const db = getFirebaseDatabase();
  if (!auth || !db) {
    return {
      success: false,
      code: "auth/network-unavailable",
      error: "Authentication service unavailable (offline)."
    };
  }

  resetVolatileSecrets();

  let anonIdentity;
  try {
    anonIdentity = await ensureAnonymousIdentity();
  } catch (err) {
    const code = (err && err.code) || "auth/anonymous-init-failed";
    return { success: false, code, error: formatAuthError(code, err && err.message) };
  }

  const anonUid = anonIdentity.uid;
  let profileId = null;

  try {
    const mapSnap = await get(ref(db, `usernameMap/${normalized}`));
    if (!mapSnap || !mapSnap.exists() || !mapSnap.val() || !mapSnap.val().profileId) {
      return { success: false, code: "auth/user-not-found", error: "Invalid username or password." };
    }
    profileId = String(mapSnap.val().profileId);

    const [saltSnap, iterSnap, verSnap] = await Promise.all([
      get(ref(db, `accounts/${profileId}/public/salt`)),
      get(ref(db, `accounts/${profileId}/public/iterations`)),
      get(ref(db, `accounts/${profileId}/public/authVersion`))
    ]);

    if (!saltSnap.exists() || !verSnap.exists()) {
      return { success: false, code: "auth/user-not-found", error: "Invalid username or password." };
    }

    const salt = saltSnap.val();
    const iterations = iterSnap.exists() ? Number(iterSnap.val()) : DEFAULT_PBKDF2_ITERATIONS;
    const authVersion = Number(verSnap.val());

    const proof = await derivePasswordVerifier(password, salt, iterations);

    try {
      await set(ref(db, `authGrants/${anonUid}`), {
        profileId,
        authVersion,
        proof,
        grantedAt: serverTimestamp()
      });
    } catch (grantErr) {
      return {
        success: false,
        code: (grantErr && grantErr.code) || "auth/invalid-credential",
        error: "Invalid username or password."
      };
    }

    const pubSnap = await get(ref(db, `accounts/${profileId}/public`));
    if (!pubSnap || !pubSnap.exists()) {
      try { await remove(ref(db, `authGrants/${anonUid}`)); } catch (e) {}
      return {
        success: false,
        code: "auth/profile-missing",
        error: "Account is disabled or unavailable."
      };
    }

    const pub = pubSnap.val();
    if (!pub || pub.active !== true || !VALID_ROLES.has(pub.role)) {
      try { await remove(ref(db, `authGrants/${anonUid}`)); } catch (e) {}
      return {
        success: false,
        code: "auth/user-disabled",
        error: "Account is disabled or has invalid role metadata."
      };
    }

    if (pub.mustChangePassword === true) {
      // Retain only volatile proof in module memory until personal password onboarding finishes
      volatilePendingProof = { anonUid, profileId, proof };
    }

    purgeLegacyLocalAuthStorage();

    return {
      success: true,
      uid: anonUid,
      profileId,
      username: pub.username,
      role: pub.role,
      authVersion: Number(pub.authVersion),
      mustChangePassword: pub.mustChangePassword === true,
      reusedAnonUid: anonIdentity.reused
    };
  } catch (err) {
    const code = (err && err.code) || "auth/sign-in-failed";
    return {
      success: false,
      code,
      error: formatAuthError(code, err && err.message)
    };
  }
}

/**
 * Atomic credential rotation under `/accounts/{profileId}` + grant refresh under `/authGrants/{anonUid}`.
 */
async function rotateOwnAccountCredentials({ anonUid, profileId, prevProof, newPassword }) {
  const db = getFirebaseDatabase();
  if (!db) {
    return { success: false, stage: "precheck", error: "Database unavailable (offline)." };
  }

  let curPub;
  try {
    const pubSnap = await get(ref(db, `accounts/${profileId}/public`));
    if (!pubSnap || !pubSnap.exists()) {
      return { success: false, stage: "precheck", error: "Account profile missing." };
    }
    curPub = pubSnap.val();
  } catch (err) {
    return {
      success: false,
      stage: "precheck",
      error: (err && err.message) || "Failed to read account metadata."
    };
  }

  const nextVersion = Number(curPub.authVersion) + 1;
  const newSalt = generateRandomHex(16);
  const newVerifier = await derivePasswordVerifier(newPassword, newSalt, DEFAULT_PBKDF2_ITERATIONS);

  selfCredentialRotationState = {
    inProgress: true,
    profileId,
    expectedAuthVersion: nextVersion
  };

  try {
    await set(ref(db, `accounts/${profileId}`), {
      public: buildCleanPublicAccount(curPub, {
        mustChangePassword: false,
        authVersion: nextVersion,
        salt: newSalt,
        iterations: DEFAULT_PBKDF2_ITERATIONS
      }),
      private: {
        verifier: newVerifier,
        prevProof
      }
    });
  } catch (err) {
    selfCredentialRotationState = { inProgress: false, profileId: null, expectedAuthVersion: null };
    const code = (err && err.code) || "db/write-failed";
    return {
      success: false,
      stage: "accountRotation",
      code,
      error: code === "PERMISSION_DENIED" || /permission_denied|permission denied/i.test(err && err.message)
        ? "Current password is incorrect or rotation rule denied write."
        : ((err && err.message) || "Credential rotation failed.")
    };
  }

  try {
    await set(ref(db, `authGrants/${anonUid}`), {
      profileId,
      authVersion: nextVersion,
      proof: newVerifier,
      grantedAt: serverTimestamp()
    });
  } catch (grantErr) {
    selfCredentialRotationState = { inProgress: false, profileId: null, expectedAuthVersion: null };
    volatilePendingGrantRefresh = { anonUid, profileId, authVersion: nextVersion, proof: newVerifier };
    return {
      success: false,
      stage: "grantRefresh",
      credentialsRotated: true,
      authVersion: nextVersion,
      code: (grantErr && grantErr.code) || "db/grant-write-failed",
      error: (grantErr && grantErr.message) || "Credentials updated, but session grant refresh failed."
    };
  }

  selfCredentialRotationState = {
    inProgress: false,
    profileId,
    expectedAuthVersion: nextVersion
  };
  resetVolatileSecrets();
  return { success: true, authVersion: nextVersion, profileId };
}

/**
 * Completes mandatory first-time / reset onboarding atomically under `/accounts/{profileId}`.
 * @param {string} anonUid
 * @param {string} profileId
 * @param {string} newPassword
 * @param {string|null} confirmPassword
 * @param {string|null} currentTempPassword
 */
export async function completeFirstTimeOnboarding(
  anonUid,
  profileId,
  newPassword,
  confirmPassword = null,
  currentTempPassword = null
) {
  if (!newPassword || typeof newPassword !== "string" || newPassword.length < 8) {
    return {
      success: false,
      stage: "validation",
      error: "Password must be at least 8 characters."
    };
  }
  if (confirmPassword !== null && newPassword !== confirmPassword) {
    return {
      success: false,
      stage: "validation",
      error: "New passwords do not match."
    };
  }

  const auth = getFirebaseAuth();
  const db = getFirebaseDatabase();
  if (!auth || !auth.currentUser || !db || auth.currentUser.uid !== anonUid || !isValidProfileIdFormat(profileId)) {
    return {
      success: false,
      stage: "precheck",
      requiresRecentLogin: true,
      error: "Active authentication session missing or mismatched."
    };
  }

  let prevProof = null;
  if (volatilePendingProof && volatilePendingProof.anonUid === anonUid && volatilePendingProof.profileId === profileId) {
    prevProof = volatilePendingProof.proof;
  } else if (currentTempPassword) {
    const [saltSnap, iterSnap] = await Promise.all([
      get(ref(db, `accounts/${profileId}/public/salt`)),
      get(ref(db, `accounts/${profileId}/public/iterations`))
    ]);
    if (!saltSnap.exists()) {
      return { success: false, stage: "precheck", requiresRecentLogin: true, error: "Account record missing." };
    }
    prevProof = await derivePasswordVerifier(
      currentTempPassword,
      saltSnap.val(),
      iterSnap.exists() ? Number(iterSnap.val()) : DEFAULT_PBKDF2_ITERATIONS
    );
  } else {
    return {
      success: false,
      stage: "precheck",
      requiresRecentLogin: true,
      error: "Temporary password proof unavailable. Please sign in again."
    };
  }

  return await rotateOwnAccountCredentials({ anonUid, profileId, prevProof, newPassword });
}

/**
 * Retries writing `/authGrants/{anonUid}` only if atomic `/accounts/{profileId}` rotation succeeded
 * while grant refresh experienced a transient error.
 */
export async function retryOnboardingFlagUpdate(anonUid) {
  const auth = getFirebaseAuth();
  const db = getFirebaseDatabase();
  if (!auth || !auth.currentUser || !db || auth.currentUser.uid !== anonUid || !volatilePendingGrantRefresh) {
    return { success: false, error: "Pending session grant refresh unavailable. Please sign in with your new password." };
  }
  if (volatilePendingGrantRefresh.anonUid !== anonUid) {
    return { success: false, error: "Session identity mismatch." };
  }
  try {
    const { profileId, authVersion, proof } = volatilePendingGrantRefresh;
    await set(ref(db, `authGrants/${anonUid}`), {
      profileId,
      authVersion,
      proof,
      grantedAt: serverTimestamp()
    });
    resetVolatileSecrets();
    return { success: true, authVersion };
  } catch (err) {
    return { success: false, error: (err && err.message) || "Database write failed." };
  }
}

/**
 * Signed-in password rotation (`/reset-password`):
 * Requires the caller's current password (`prevProof`), rotates salt/verifier/authVersion atomically,
 * preserves ONLY this tab's session via grant refresh, and immediately invalidates other tabs & old password.
 */
export async function changeSignedInPassword(currentPassword, newPassword, confirmPassword = null, profileIdHint = null) {
  if (!currentPassword || typeof currentPassword !== "string") {
    return { success: false, stage: "validation", code: "auth/empty-current-password", error: "Current password is required." };
  }
  if (!newPassword || typeof newPassword !== "string" || newPassword.length < 8) {
    return { success: false, stage: "validation", code: "auth/weak-password", error: "New password must be at least 8 characters." };
  }
  if (confirmPassword !== null && newPassword !== confirmPassword) {
    return { success: false, stage: "validation", code: "auth/confirm-mismatch", error: "New passwords do not match." };
  }

  const auth = getFirebaseAuth();
  const db = getFirebaseDatabase();
  if (!auth || !auth.currentUser || !db) {
    return { success: false, stage: "precheck", code: "auth/no-current-user", error: "No active authentication session (offline)." };
  }

  const anonUid = auth.currentUser.uid;
  const profileId = profileIdHint || sessionStorage.getItem("auth_profile_id");
  if (!profileId || !isValidProfileIdFormat(profileId)) {
    return { success: false, stage: "precheck", code: "auth/missing-identity", error: "Unable to resolve active account profile ID." };
  }

  try {
    const [saltSnap, iterSnap] = await Promise.all([
      get(ref(db, `accounts/${profileId}/public/salt`)),
      get(ref(db, `accounts/${profileId}/public/iterations`))
    ]);
    if (!saltSnap.exists()) {
      return { success: false, stage: "precheck", error: "Account credential metadata missing." };
    }
    const prevProof = await derivePasswordVerifier(
      currentPassword,
      saltSnap.val(),
      iterSnap.exists() ? Number(iterSnap.val()) : DEFAULT_PBKDF2_ITERATIONS
    );

    const rot = await rotateOwnAccountCredentials({ anonUid, profileId, prevProof, newPassword });
    if (!rot.success) {
      return rot;
    }

    // Keep client session login time synced cleanly without altering anonUid
    return { success: true, authVersion: rot.authVersion, profileId };
  } catch (err) {
    return {
      success: false,
      stage: "accountRotation",
      code: (err && err.code) || "auth/reset-failed",
      error: (err && err.message) || "Password change failed."
    };
  }
}

/**
 * Fetches all provisioned `/accounts/{profileId}/public` records via `/usernameMap` (ADMIN only).
 * Never reads `/private`.
 * @returns {Promise<{success: boolean, profiles?: object, error?: string}>}
 */
export async function fetchAllUserProfiles() {
  const db = getFirebaseDatabase();
  if (!db) {
    return { success: false, error: "Database unavailable (offline)." };
  }
  try {
    const mapSnap = await get(ref(db, "usernameMap"));
    const mapObj = (mapSnap && typeof mapSnap.exists === "function" && mapSnap.exists()) ? (mapSnap.val() || {}) : {};
    const profileEntries = await Promise.all(
      Object.values(mapObj).map(async (entry) => {
        const pid = entry && entry.profileId ? String(entry.profileId) : "";
        if (!pid) return null;
        try {
          const pubSnap = await get(ref(db, `accounts/${pid}/public`));
          if (pubSnap && typeof pubSnap.exists === "function" && pubSnap.exists()) {
            return [pid, pubSnap.val()];
          }
        } catch (e) {}
        return null;
      })
    );
    const profiles = {};
    for (const pair of profileEntries) {
      if (pair && pair[1]) {
        profiles[pair[0]] = pair[1];
      }
    }
    return { success: true, profiles };
  } catch (err) {
    return { success: false, error: (err && err.message) || "Permission denied or network failure." };
  }
}

/**
 * Looks up a single account's public profile by username (case-insensitive).
 * @param {string} username
 * @returns {Promise<{success: boolean, matches?: Array<{profileId: string, uid: string, profile: object}>, error?: string}>}
 */
export async function findUserProfilesByUsername(username) {
  const targetLower = normalizeUsername(username);
  if (!targetLower || !isValidUsernameFormat(username)) {
    return { success: false, error: "Invalid username." };
  }
  const db = getFirebaseDatabase();
  if (!db) {
    return { success: false, error: "Database unavailable (offline)." };
  }

  try {
    const mapSnap = await get(ref(db, `usernameMap/${targetLower}`));
    if (!mapSnap || typeof mapSnap.exists !== "function" || !mapSnap.exists()) {
      return { success: true, matches: [] };
    }
    const pid = mapSnap.val() && mapSnap.val().profileId ? String(mapSnap.val().profileId) : "";
    if (!pid) {
      return { success: true, matches: [] };
    }
    const pubSnap = await get(ref(db, `accounts/${pid}/public`));
    if (!pubSnap || typeof pubSnap.exists !== "function" || !pubSnap.exists()) {
      return { success: true, matches: [] };
    }
    const pub = pubSnap.val();
    return {
      success: true,
      matches: [{ profileId: pid, uid: pid, profile: pub }]
    };
  } catch (err) {
    return { success: false, error: (err && err.message) || "Database lookup failed." };
  }
}

/**
 * Provisions a new user account atomically under `/usernameMap` + `/accounts/{profileId}` (ADMIN only).
 * Generates a 16-char CSPRNG one-time temporary password (returned once; never stored in plaintext).
 * @param {string} username
 * @param {string} role
 * @param {string|null} providedTempPassword
 */
export async function adminAddUser(username, role = "USER", providedTempPassword = null) {
  const cleanUsername = typeof username === "string" ? username.trim() : "";
  if (!isValidUsernameFormat(cleanUsername)) {
    return { success: false, error: "Invalid username format. Use 1-64 characters: letters, numbers, '-' or '_'." };
  }
  if (!VALID_ROLES.has(role)) {
    return { success: false, error: "Invalid role. Expected USER or ADMIN." };
  }

  const db = getFirebaseDatabase();
  if (!db) {
    return { success: false, error: "Database unavailable (offline)." };
  }

  const unameLower = normalizeUsername(cleanUsername);
  const profileId = usernameToProfileId(cleanUsername);

  try {
    const existingMap = await get(ref(db, `usernameMap/${unameLower}`));
    if (existingMap && typeof existingMap.exists === "function" && existingMap.exists()) {
      return { success: false, error: `Username '${cleanUsername}' is already provisioned.` };
    }
  } catch (err) {
    return { success: false, error: `Cannot verify username uniqueness: ${(err && err.message) || 'Permission denied'}` };
  }

  const tempPassword = providedTempPassword || generateTempPassword(16);
  const salt = generateRandomHex(16);
  const verifier = await derivePasswordVerifier(tempPassword, salt, DEFAULT_PBKDF2_ITERATIONS);

  try {
    await update(ref(db), {
      [`usernameMap/${unameLower}`]: { profileId },
      [`accounts/${profileId}`]: {
        public: {
          profileId,
          username: cleanUsername,
          usernameLower: unameLower,
          role,
          active: true,
          mustChangePassword: true,
          authVersion: 1,
          salt,
          iterations: DEFAULT_PBKDF2_ITERATIONS
        },
        private: {
          verifier
        }
      }
    });
    return {
      success: true,
      profileId,
      username: cleanUsername,
      role,
      tempPassword
    };
  } catch (err) {
    return { success: false, error: (err && err.message) || "Database write rejected." };
  }
}

/**
 * Resets a target user's password to a fresh 16-char CSPRNG one-time temporary password,
 * bumps `authVersion`, sets `mustChangePassword: true`, and terminates active presence sessions atomically (ADMIN only).
 * @param {string} username
 */
export async function adminResetUserPassword(username) {
  const cleanUsername = typeof username === "string" ? username.trim() : "";
  if (!isValidUsernameFormat(cleanUsername)) {
    return { success: false, error: "Invalid username format." };
  }
  const db = getFirebaseDatabase();
  if (!db) {
    return { success: false, error: "Database unavailable (offline)." };
  }

  const unameLower = normalizeUsername(cleanUsername);
  try {
    const mapSnap = await get(ref(db, `usernameMap/${unameLower}`));
    if (!mapSnap || !mapSnap.exists() || !mapSnap.val() || !mapSnap.val().profileId) {
      return { success: false, error: `User '${cleanUsername}' is not provisioned.` };
    }
    const profileId = String(mapSnap.val().profileId);

    const pubSnap = await get(ref(db, `accounts/${profileId}/public`));
    if (!pubSnap || !pubSnap.exists()) {
      return { success: false, error: `Account record missing for '${cleanUsername}'.` };
    }
    const pub = pubSnap.val();
    const nextVersion = Number(pub.authVersion) + 1;
    const tempPassword = generateTempPassword(16);
    const newSalt = generateRandomHex(16);
    const verifier = await derivePasswordVerifier(tempPassword, newSalt, DEFAULT_PBKDF2_ITERATIONS);

    const updates = {
      [`accounts/${profileId}`]: {
        public: buildCleanPublicAccount(pub, {
          mustChangePassword: true,
          authVersion: nextVersion,
          salt: newSalt,
          iterations: DEFAULT_PBKDF2_ITERATIONS
        }),
        private: {
          verifier
        }
      }
    };

    // Immediately mark all active sessions for target user terminated in the same atomic write
    try {
      const presSnap = await get(ref(db, `presence/${profileId}`));
      if (presSnap && typeof presSnap.exists === "function" && presSnap.exists()) {
        for (const [sid, sess] of Object.entries(presSnap.val() || {})) {
          if (sess && !sess.terminated) {
            updates[`presence/${profileId}/${sid}/terminated`] = true;
          }
        }
      }
    } catch (e) {}

    await update(ref(db), updates);

    return {
      success: true,
      profileId,
      username: pub.username,
      role: pub.role,
      authVersion: nextVersion,
      tempPassword
    };
  } catch (err) {
    return { success: false, error: (err && err.message) || "Failed to reset user password." };
  }
}

/**
 * Removes a target user's `/usernameMap`, `/accounts`, and `/presence` records atomically (ADMIN only).
 * Refuses self-removal (also blocked server-side by RTDB rules).
 * @param {string} username
 * @param {string|null} callerProfileId
 */
export async function adminRemoveUser(username, callerProfileId = null) {
  const cleanUsername = typeof username === "string" ? username.trim() : "";
  if (!isValidUsernameFormat(cleanUsername)) {
    return { success: false, error: "Invalid username format." };
  }

  const db = getFirebaseDatabase();
  if (!db) {
    return { success: false, error: "Database unavailable (offline)." };
  }

  const unameLower = normalizeUsername(cleanUsername);
  const myPid = callerProfileId || sessionStorage.getItem("auth_profile_id") || null;

  try {
    const mapSnap = await get(ref(db, `usernameMap/${unameLower}`));
    const profileId = (mapSnap && mapSnap.exists() && mapSnap.val() && mapSnap.val().profileId)
      ? String(mapSnap.val().profileId)
      : usernameToProfileId(cleanUsername);

    if (myPid && profileId === myPid) {
      return { success: false, error: "Refusing to remove your own currently signed-in ADMIN account." };
    }

    const pubSnap = await get(ref(db, `accounts/${profileId}/public`));
    if ((!mapSnap || !mapSnap.exists()) && (!pubSnap || !pubSnap.exists())) {
      return { success: false, error: `No provisioned account found for '${cleanUsername}'.` };
    }

    const displayName = (pubSnap && pubSnap.exists() && pubSnap.val().username) ? pubSnap.val().username : cleanUsername;

    await update(ref(db), {
      [`usernameMap/${unameLower}`]: null,
      [`presence/${profileId}`]: null,
      [`accounts/${profileId}`]: null
    });

    return { success: true, profileId, username: displayName };
  } catch (err) {
    return { success: false, error: (err && err.message) || "Failed to remove user account." };
  }
}

/**
 * Synchronizes session timer across reload using `/presence/{profileId}` or active grant timestamp.
 */
export async function syncSessionTimer(profileId, anonUid = null) {
  const now = Date.now();
  const stored = sessionStorage.getItem("auth_login_time");
  const parsedStored = stored ? parseInt(stored, 10) : NaN;
  if (!isNaN(parsedStored) && (now - parsedStored) >= SESSION_TTL_MS) {
    return parsedStored;
  }
  let finalStartTime = (!isNaN(parsedStored) && (now - parsedStored) >= 0) ? parsedStored : now;

  const db = getFirebaseDatabase();
  if (db) {
    if (anonUid) {
      try {
        const gSnap = await get(ref(db, `authGrants/${anonUid}/grantedAt`));
        if (gSnap && typeof gSnap.exists === "function" && gSnap.exists()) {
          const gAt = Number(gSnap.val());
          if (!isNaN(gAt) && gAt > 0 && (now - gAt) >= 0 && (now - gAt) < SESSION_TTL_MS && gAt < finalStartTime) {
            finalStartTime = gAt;
          }
        }
      } catch (e) {}
    }
    if (profileId) {
      try {
        const snap = await get(ref(db, `presence/${profileId}`));
        if (snap && typeof snap.exists === "function" && snap.exists()) {
          const sessions = snap.val() || {};
          for (const sess of Object.values(sessions)) {
            if (sess && !sess.terminated && sess.writerUid === anonUid && typeof sess.loginTime === "number") {
              const elapsed = now - sess.loginTime;
              if (elapsed >= 0 && elapsed < SESSION_TTL_MS && sess.loginTime < finalStartTime) {
                finalStartTime = sess.loginTime;
              }
            }
          }
        }
      } catch (e) {}
    }
  }

  sessionStorage.setItem("auth_login_time", finalStartTime.toString());
  return finalStartTime;
}

export async function saveSession(user, role, uid = null, profileId = null) {
  const effectiveProfileId = profileId || usernameToProfileId(user);
  sessionStorage.setItem("auth_user", user);
  sessionStorage.setItem("auth_role", role);
  if (uid) {
    sessionStorage.setItem("auth_uid", uid);
  }
  if (effectiveProfileId) {
    sessionStorage.setItem("auth_profile_id", effectiveProfileId);
  }
  if (!sessionStorage.getItem("auth_login_time")) {
    sessionStorage.setItem("auth_login_time", Date.now().toString());
  }
  return await syncSessionTimer(effectiveProfileId, uid);
}

export function clearSession() {
  sessionStorage.removeItem("auth_user");
  sessionStorage.removeItem("auth_role");
  sessionStorage.removeItem("auth_uid");
  sessionStorage.removeItem("auth_profile_id");
  sessionStorage.removeItem("auth_login_time");
}

/**
 * Ordinary application logout:
 * Removes `/authGrants/{anonUid}` and clears local application session state WITHOUT calling Firebase `signOut()`,
 * so the tab's anonymous Firebase Auth identity (`uid`) is preserved for future logins (0 UID churn).
 */
export async function signOutTerminalUser() {
  resetVolatileSecrets();
  selfCredentialRotationState = { inProgress: false, profileId: null, expectedAuthVersion: null };
  const storedUid = sessionStorage.getItem("auth_uid");
  try {
    const auth = getFirebaseAuth();
    const db = getFirebaseDatabase();
    const activeUid = (auth && auth.currentUser && auth.currentUser.uid) ? auth.currentUser.uid : storedUid;
    if (db && activeUid && auth && auth.currentUser) {
      await Promise.race([
        remove(ref(db, `authGrants/${activeUid}`)),
        new Promise((resolve) => setTimeout(resolve, 1500))
      ]);
    }
  } catch (err) {
    console.debug("[Auth] Grant revocation warning:", err && err.message);
  } finally {
    clearSession();
  }
}

/**
 * Explicitly clears BOTH application authorization AND the browser tab's anonymous Firebase Auth identity (`signOut()`).
 * Separate from ordinary `/logout` so normal login/logout cycles never churn Firebase Auth accounts.
 */
export async function clearBrowserAnonymousIdentity() {
  await signOutTerminalUser();
  ownedAnonUid = null;
  duplicateCheckDoneForUid = null;
  try {
    const auth = getFirebaseAuth();
    if (auth && typeof signOut === "function") {
      await signOut(auth);
    }
  } catch (err) {
    console.debug("[Auth] Explicit anonymous identity clear warning:", err && err.message);
  }
}

export function getCurrentSession() {
  const user = sessionStorage.getItem("auth_user");
  const role = sessionStorage.getItem("auth_role");
  const uid = sessionStorage.getItem("auth_uid");
  const profileId = sessionStorage.getItem("auth_profile_id");
  const loginTimeStr = sessionStorage.getItem("auth_login_time");

  if (!user || !loginTimeStr) return null;

  const loginTime = parseInt(loginTimeStr, 10);
  if (isNaN(loginTime)) {
    clearSession();
    return null;
  }

  const elapsed = Date.now() - loginTime;
  if (elapsed >= SESSION_TTL_MS) {
    clearSession();
    return null;
  }

  return {
    user,
    role: VALID_ROLES.has(role) ? role : "USER",
    uid: uid || null,
    profileId: profileId || usernameToProfileId(user),
    loginTime,
    remainingMs: SESSION_TTL_MS - elapsed
  };
}

export function isSessionActive() {
  return getCurrentSession() !== null;
}

export function formatRemainingTime(remainingMs) {
  if (remainingMs <= 0 || isNaN(remainingMs)) return "00:00:00";
  const totalSeconds = Math.floor(remainingMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [
    hours.toString().padStart(2, "0"),
    minutes.toString().padStart(2, "0"),
    seconds.toString().padStart(2, "0")
  ].join(":");
}
