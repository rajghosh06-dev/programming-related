/**
 * Production Cloud Presence & Heartbeat Engine
 * Uses Firebase Realtime Database (/presence/{profileId}/{sessionId}) to track live
 * multi-device sessions bound per tab via writerUid === auth.uid (Anonymous Auth session identity).
 */

import {
  ref,
  set,
  get,
  update,
  remove,
  onValue,
  onDisconnect,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";

import {
  FIREBASE_CONFIG,
  validateDatabaseEndpoint,
  getActiveFirebaseConfig,
  getFirebaseDatabase,
  getFirebaseAuth
} from './firebase_config.js';
import {
  signOutTerminalUser,
  clearSession,
  usernameToProfileId,
  getSelfCredentialRotationState
} from './auth.js';

export {
  FIREBASE_CONFIG,
  validateDatabaseEndpoint,
  getActiveFirebaseConfig,
  getFirebaseDatabase,
  getFirebaseAuth
};

/**
 * HTML Entity Encoder for untrusted strings
 * Strictly encodes &, <, >, ", and ' to prevent HTML/attribute injection.
 * @param {*} val
 * @returns {string}
 */
export function escapeHTML(val) {
  if (val === null || val === undefined) return "";
  return String(val)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

let db = null;
let currentSessionId = null;
let activePresenceUid = null; // Stores active profileId (u_<usernameLower>) for /presence/{profileId}
let activePresenceWriterUid = null; // Stores tab's Firebase Anonymous Auth UID (writerUid)
let activePresenceRole = null;
let presenceListeners = [];
let cachedPresenceMap = {};
let cachedUserProfiles = {};
const sessionIdToUid = new Map();

export const DEFAULT_PRESENCE_INIT_TIMEOUT_MS = 2000;

let terminationUnsubscribe = null;
let accountRevocationUnsubscribe = null;
let connectedUnsubscribe = null;
let activeUnsubscribe = null;
let currentSubscribedKey = null;
let sessionLocallyTerminated = false;
let sessionSyncedToDb = false;
let isCloudConnected = false;
let presenceSyncState = "idle"; // "idle" | "syncing" | "synced" | "degraded" | "disconnected" | "offline"
let lastPresenceSyncError = null;
let connectionGeneration = 0;
let syncInFlightGeneration = 0;
let syncInFlightPromise = null;
let initTimeoutHandle = null;
const terminatedSessionIds = new Set();
const revokedSessionKeys = new Set();
let revocationInFlightPromise = null;
let revocationHandlingCount = 0;
let popoverEventsInitialized = false;
let activityListenersBound = false;
const expandedUsers = new Set();

function sanitizePresenceSyncError(err) {
  if (!err) return "Unknown synchronization error.";
  const raw = (typeof err.message === "string" && err.message.trim()) ? err.message.trim() : String(err);
  if (/permission_denied|permission denied/i.test(raw)) return "Permission denied.";
  if (/network|offline|timeout|disconnected/i.test(raw)) return "Network connection unavailable.";
  return raw.slice(0, 120);
}

export function getPresenceSyncState() {
  return {
    state: presenceSyncState,
    sessionSyncedToDb,
    isCloudConnected,
    connectionGeneration,
    lastError: lastPresenceSyncError
  };
}

function notifyPresenceSyncListeners() {
  for (const listener of presenceListeners) {
    try {
      const map = cachedPresenceMap || {};
      const nonTerminated = Object.values(map).filter(s => s && !s.terminated);
      listener(map, nonTerminated.length);
    } catch (e) {}
  }
}

/**
 * Classifies genuine Firebase RTDB / Auth permission-denied errors from error code or SDK message,
 * while ignoring generic network failures, disconnects, and timeouts.
 * @param {*} err
 * @returns {boolean}
 */
export function isPermissionDeniedError(err) {
  if (!err || typeof err !== "object") return false;
  const normalizedCode = typeof err.code === "string"
    ? err.code.trim().toUpperCase().replace(/-/g, "_")
    : "";
  if (normalizedCode === "PERMISSION_DENIED" || normalizedCode === "AUTH/PERMISSION_DENIED" || normalizedCode === "DATABASE/PERMISSION_DENIED") {
    return true;
  }
  const msg = typeof err.message === "string" ? err.message.trim().toLowerCase() : "";
  return (
    msg.startsWith("permission_denied") ||
    msg.includes("permission_denied at") ||
    msg.includes("permission denied")
  );
}

export function getPresenceRevocationState() {
  return {
    invocationCount: revocationHandlingCount,
    inProgress: Boolean(revocationInFlightPromise),
    sessionLocallyTerminated,
    revokedSessionKeys: Array.from(revokedSessionKeys)
  };
}

let currentSessionStatus = "active";
let isInactive = false;
let inactivityTimer = null;
let presenceHeartbeatInterval = null;

export function setCachedUserProfiles(profiles) {
  cachedUserProfiles = (profiles && typeof profiles === "object") ? profiles : {};
}

export function getCachedUserProfiles() {
  return cachedUserProfiles;
}

/**
 * Resets 90-second inactivity timer and handles active/idle transition
 */
export function resetInactivityTimer() {
  if (inactivityTimer) {
    clearTimeout(inactivityTimer);
  }
  inactivityTimer = setTimeout(() => {
    isInactive = true;
    updatePresenceStatus("idle");
  }, 90000); // 90 seconds
}

/**
 * Immediately marks session active and resets inactivity timer
 */
export function markActive() {
  isInactive = false;
  if (currentSessionStatus !== "active") {
    updatePresenceStatus("active");
  }
  resetInactivityTimer();
}

/**
 * Evaluates the current presence status based on window focus, visibility, and user activity
 */
export function getEvaluatedStatus() {
  const isHidden = typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden");
  if (isHidden) return "idle";
  return isInactive ? "idle" : "active";
}

function resolveAuthenticatedProfileId(explicitProfileId = null) {
  if (explicitProfileId) {
    if (explicitProfileId.startsWith("u_")) return explicitProfileId;
    if (sessionStorage.getItem("auth_profile_id") && explicitProfileId === sessionStorage.getItem("auth_uid")) {
      return sessionStorage.getItem("auth_profile_id");
    }
    return explicitProfileId;
  }
  if (activePresenceUid) return activePresenceUid;
  const storedPid = sessionStorage.getItem("auth_profile_id");
  if (storedPid) return storedPid;
  const authUser = sessionStorage.getItem("auth_user");
  return authUser ? usernameToProfileId(authUser) : null;
}

function resolveAuthenticatedWriterUid(explicitWriterUid = null) {
  if (explicitWriterUid) return explicitWriterUid;
  if (activePresenceWriterUid) return activePresenceWriterUid;
  const auth = getFirebaseAuth();
  if (auth && auth.currentUser && auth.currentUser.uid) {
    return auth.currentUser.uid;
  }
  return sessionStorage.getItem("auth_uid") || null;
}

// Preserve backwards-compatible helper alias where profileId is the RTDB key
function resolveAuthenticatedUid(explicitId = null) {
  return resolveAuthenticatedProfileId(explicitId);
}

/**
 * Explicitly updates the local session presence status in Firebase RTDB
 */
export function updatePresenceStatus(status) {
  if (!status) status = getEvaluatedStatus();
  if (currentSessionStatus === status && !isInactive && status === "active") {
    return;
  }
  currentSessionStatus = status;
  if (status === "active") {
    isInactive = false;
  } else if (status === "idle") {
    isInactive = true;
  }

  const uid = resolveAuthenticatedUid();
  if (!uid || sessionLocallyTerminated) {
    return;
  }

  const sessionId = getSessionId();
  if (sessionId && terminatedSessionIds.has(sessionId)) {
    return;
  }

  if (cachedPresenceMap && cachedPresenceMap[sessionId]) {
    cachedPresenceMap[sessionId].status = status;
  }

  if (cachedPresenceMap) {
    for (const listener of presenceListeners) {
      try {
        const nonTerminated = Object.values(cachedPresenceMap).filter(s => s && !s.terminated);
        listener(cachedPresenceMap, nonTerminated.length);
      } catch (e) {}
    }
  }

  const database = getFirebaseDb();
  if (!database || !sessionId || !uid || !sessionSyncedToDb) return;
  try {
    const userPresenceRef = ref(database, `presence/${uid}/${sessionId}`);
    update(userPresenceRef, {
      status: status,
      lastActive: serverTimestamp()
    }).catch((err) => {
      if (isPermissionDeniedError(err)) {
        handlePresenceAuthorizationLoss({
          err,
          source: "statusUpdate",
          uid,
          sessionId
        });
      }
    });
  } catch (e) {}
}

export const updateStatus = updatePresenceStatus;

export function initFirebase() {
  db = getFirebaseDatabase();
  return db;
}

export function getFirebaseDb() {
  db = getFirebaseDatabase();
  return db;
}

/**
 * Generates and strictly validates an authentic Windows device identifier: DESKTOP-XXXXXXX
 */
export function getDeviceId() {
  const current = localStorage.getItem("pwsh_terminal_device_id");
  const testTokens = ["WIN1", "WIN2", "K1", "K2", "MOCK"];
  const hasTestToken = current && testTokens.some(token => current.includes(token));
  const isValidFormat = current && /^DESKTOP-[A-Z0-9]{7}$/.test(current);

  if (!current || hasTestToken || !isValidFormat) {
    localStorage.removeItem("pwsh_terminal_device_id");
    const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let code = "";
    for (let i = 0; i < 7; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    const deviceId = `DESKTOP-${code}`;
    localStorage.setItem("pwsh_terminal_device_id", deviceId);
    return deviceId;
  }
  return current;
}

export function getSessionLoginTime() {
  const t = sessionStorage.getItem("auth_login_time");
  return t ? parseInt(t, 10) : Date.now();
}

export function getSessionId() {
  if (currentSessionId) return currentSessionId;
  let stored = sessionStorage.getItem("pwsh_session_id");
  if (!stored) {
    const randomSuffix = Math.random().toString(36).substring(2, 8);
    stored = `sess_${Date.now().toString(36)}_${randomSuffix}`;
    sessionStorage.setItem("pwsh_session_id", stored);
  }
  currentSessionId = stored;
  return currentSessionId;
}

function getCurrentPresenceUser() {
  const authUser = sessionStorage.getItem("auth_user");
  return authUser && authUser.trim().length > 0 ? authUser.trim() : null;
}

function bindActivityListenersOnce() {
  if (activityListenersBound) return;
  activityListenersBound = true;

  if (typeof window !== "undefined") {
    ['keydown', 'mousedown', 'pointerdown', 'input', 'click', 'scroll'].forEach((evt) => {
      window.addEventListener(evt, () => markActive(), { passive: true });
    });
    window.addEventListener("focus", () => markActive());
  }

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden || document.visibilityState === "hidden") {
        updatePresenceStatus("idle");
      } else {
        markActive();
      }
    });
  }
}

/**
 * Starts the presence heartbeat and disconnect cleanup handlers for an authenticated UID.
 * Safely checks existing RTDB state before writing on connect/reconnect so Admin terminations
 * are never overwritten or revived.
 * @param {string|null} explicitUid
 * @param {string|null} explicitUsername
 * @returns {Promise<{initialized: boolean, reused?: boolean, offline?: boolean, terminated?: boolean, deferred?: boolean, error?: string}>}
 */
export function initPresenceEngine(explicitProfileId = null, explicitUsername = null, explicitWriterUid = null, options = {}) {
  const uid = resolveAuthenticatedProfileId(explicitProfileId);
  const writerUid = resolveAuthenticatedWriterUid(explicitWriterUid);
  const username = explicitUsername || getCurrentPresenceUser();
  if (!uid || !writerUid || !username) {
    return Promise.resolve({ initialized: false });
  }

  const sessionId = getSessionId();
  if (revocationInFlightPromise || revokedSessionKeys.has(sessionId) || terminatedSessionIds.has(sessionId)) {
    return Promise.resolve({ initialized: false, terminated: true });
  }

  if (activePresenceUid === uid && activePresenceWriterUid === writerUid && connectedUnsubscribe && !sessionLocallyTerminated) {
    if (sessionSyncedToDb) {
      return Promise.resolve({ initialized: true, reused: true, sessionSyncedToDb: true });
    }
    return Promise.resolve({
      initialized: false,
      reused: true,
      degraded: true,
      error: lastPresenceSyncError || "Presence synchronization still pending."
    });
  }

  stopPresenceEngineLoops();
  const gen = ++connectionGeneration;
  sessionLocallyTerminated = false;
  sessionSyncedToDb = false;
  isCloudConnected = false;
  presenceSyncState = "syncing";
  lastPresenceSyncError = null;
  activePresenceUid = uid;
  activePresenceWriterUid = writerUid;

  const database = getFirebaseDb();
  if (!database) {
    presenceSyncState = "offline";
    lastPresenceSyncError = "Database unavailable (offline).";
    console.warn("[Presence] Database unavailable; running in offline presence mode.");
    notifyPresenceSyncListeners();
    return Promise.resolve({ initialized: false, offline: true, degraded: true, error: lastPresenceSyncError });
  }

  const userPresenceRef = ref(database, `presence/${uid}/${sessionId}`);
  const connectedRef = ref(database, ".info/connected");

  const isStaleGeneration = () => (
    gen !== connectionGeneration ||
    Boolean(revocationInFlightPromise) ||
    sessionLocallyTerminated ||
    terminatedSessionIds.has(sessionId) ||
    activePresenceUid !== uid ||
    activePresenceWriterUid !== writerUid
  );

  const syncPresenceOnConnect = () => {
    if (syncInFlightPromise && syncInFlightGeneration === gen) {
      return syncInFlightPromise;
    }

    const runSync = async () => {
      if (isStaleGeneration()) {
        return { synced: false, stale: true };
      }

      try {
        const existingSnap = await get(userPresenceRef);
        if (isStaleGeneration()) {
          return { synced: false, stale: true };
        }

        if (existingSnap && typeof existingSnap.exists === "function" && existingSnap.exists()) {
          const existing = existingSnap.val();
          if (existing && existing.terminated === true) {
            handleRemoteTermination(undefined, { source: "reconnectTerminatedFlag", uid, sessionId });
            return { synced: false, terminated: true };
          }

          try {
            await onDisconnect(userPresenceRef).remove();
          } catch (disconnErr) {
            if (isStaleGeneration()) return { synced: false, stale: true };
            sessionSyncedToDb = false;
            presenceSyncState = "degraded";
            lastPresenceSyncError = `onDisconnect registration failed: ${sanitizePresenceSyncError(disconnErr)}`;
            console.warn("[Presence]", lastPresenceSyncError);
            notifyPresenceSyncListeners();
            return { synced: false, degraded: true, error: lastPresenceSyncError };
          }

          if (isStaleGeneration()) {
            return { synced: false, stale: true };
          }

          await update(userPresenceRef, {
            status: getEvaluatedStatus(),
            lastActive: serverTimestamp()
          });
        } else {
          if (isStaleGeneration()) {
            return { synced: false, stale: true };
          }

          const profSnap = await get(ref(database, `accounts/${uid}/public`));
          if (isStaleGeneration()) {
            return { synced: false, stale: true };
          }
          const pub = (profSnap && typeof profSnap.exists === "function" && profSnap.exists()) ? profSnap.val() : null;
          if (!pub || pub.active !== true || pub.mustChangePassword === true) {
            handleRemoteTermination("Account access revoked or password reset required by administrator.", { source: "reconnectProfileMissing", uid, sessionId });
            return { synced: false, terminated: true };
          }

          try {
            await onDisconnect(userPresenceRef).remove();
          } catch (disconnErr) {
            if (isStaleGeneration()) return { synced: false, stale: true };
            sessionSyncedToDb = false;
            presenceSyncState = "degraded";
            lastPresenceSyncError = `onDisconnect registration failed: ${sanitizePresenceSyncError(disconnErr)}`;
            console.warn("[Presence]", lastPresenceSyncError);
            notifyPresenceSyncListeners();
            return { synced: false, degraded: true, error: lastPresenceSyncError };
          }

          if (isStaleGeneration()) {
            return { synced: false, stale: true };
          }

          await set(userPresenceRef, {
            profileId: uid,
            user: username,
            writerUid,
            sessionId,
            device: getDeviceId(),
            status: getEvaluatedStatus(),
            loginTime: getSessionLoginTime(),
            terminated: false,
            lastActive: serverTimestamp()
          });
        }

        if (isStaleGeneration()) {
          return { synced: false, stale: true };
        }

        sessionSyncedToDb = true;
        presenceSyncState = "synced";
        lastPresenceSyncError = null;
        notifyPresenceSyncListeners();
        return { synced: true };
      } catch (err) {
        if (isStaleGeneration()) {
          return { synced: false, stale: true };
        }
        if (isPermissionDeniedError(err)) {
          handlePresenceAuthorizationLoss({
            err,
            source: "reconnectPresenceSync",
            uid,
            sessionId,
            reason: "Account access revoked or credentials rotated."
          });
          return { synced: false, terminated: true, error: sanitizePresenceSyncError(err) };
        }
        sessionSyncedToDb = false;
        presenceSyncState = "degraded";
        lastPresenceSyncError = sanitizePresenceSyncError(err);
        console.warn("[Presence] Presence sync failed:", lastPresenceSyncError);
        notifyPresenceSyncListeners();
        return { synced: false, degraded: true, error: lastPresenceSyncError };
      }
    };

    syncInFlightGeneration = gen;
    syncInFlightPromise = runSync().finally(() => {
      if (syncInFlightGeneration === gen) {
        syncInFlightPromise = null;
      }
    });
    return syncInFlightPromise;
  };

  let resolveInitialConnect = () => {};
  let initialSettled = false;
  const initialPromise = new Promise((resolve) => {
    resolveInitialConnect = (val) => {
      if (!initialSettled) {
        initialSettled = true;
        if (initTimeoutHandle) {
          clearTimeout(initTimeoutHandle);
          initTimeoutHandle = null;
        }
        resolve(val);
      }
    };
  });

  try {
    connectedUnsubscribe = onValue(connectedRef, async (snap) => {
      if (gen !== connectionGeneration) return;
      const connected = Boolean(snap && typeof snap.val === "function" && snap.val() === true);
      if (connected) {
        isCloudConnected = true;
        if (!sessionSyncedToDb) {
          presenceSyncState = "syncing";
          notifyPresenceSyncListeners();
        }
        const syncRes = await syncPresenceOnConnect();
        if (gen !== connectionGeneration) return;
        if (syncRes && syncRes.synced) {
          resolveInitialConnect({ initialized: true, sessionSyncedToDb: true });
        } else if (syncRes && syncRes.terminated) {
          resolveInitialConnect({ initialized: false, terminated: true, error: syncRes.error });
        } else if (syncRes && syncRes.degraded) {
          resolveInitialConnect({ initialized: false, degraded: true, error: syncRes.error });
        }
      } else {
        isCloudConnected = false;
        sessionSyncedToDb = false;
        if (presenceSyncState === "synced" || presenceSyncState === "syncing") {
          presenceSyncState = "disconnected";
          notifyPresenceSyncListeners();
        }
      }
    });

    bindActivityListenersOnce();
    resetInactivityTimer();

    presenceHeartbeatInterval = setInterval(() => {
      const dbCur = getFirebaseDb();
      if (!dbCur || !sessionId || !activePresenceUid || !sessionSyncedToDb || !isCloudConnected || revocationInFlightPromise || sessionLocallyTerminated || terminatedSessionIds.has(sessionId)) {
        return;
      }
      const hbUid = activePresenceUid;
      const hbGen = gen;
      const currentEvaluated = getEvaluatedStatus();
      try {
        update(ref(dbCur, `presence/${hbUid}/${sessionId}`), {
          status: currentEvaluated,
          lastActive: serverTimestamp()
        }).catch((err) => {
          if (hbGen !== connectionGeneration) return;
          if (isPermissionDeniedError(err)) {
            handlePresenceAuthorizationLoss({
              err,
              source: "heartbeatUpdate",
              uid: hbUid,
              sessionId
            });
          } else {
            sessionSyncedToDb = false;
            presenceSyncState = "degraded";
            lastPresenceSyncError = sanitizePresenceSyncError(err);
            console.warn("[Presence] Heartbeat update degraded:", lastPresenceSyncError);
            notifyPresenceSyncListeners();
          }
        });
      } catch (e) {}
    }, 30000);
  } catch (err) {
    presenceSyncState = "degraded";
    lastPresenceSyncError = sanitizePresenceSyncError(err);
    console.warn("[Presence] Presence listener error:", lastPresenceSyncError);
    notifyPresenceSyncListeners();
    resolveInitialConnect({ initialized: false, degraded: true, error: lastPresenceSyncError });
  }

  const initTimeoutMs = (options && typeof options.initTimeoutMs === "number" && options.initTimeoutMs > 0)
    ? options.initTimeoutMs
    : DEFAULT_PRESENCE_INIT_TIMEOUT_MS;
  initTimeoutHandle = setTimeout(() => {
    if (!initialSettled && gen === connectionGeneration && !sessionSyncedToDb) {
      presenceSyncState = "degraded";
      lastPresenceSyncError = lastPresenceSyncError || (isCloudConnected ? "Presence write timed out." : "Waiting for Firebase connection.");
      console.warn("[Presence] Initialization bounded deadline expired:", lastPresenceSyncError);
      notifyPresenceSyncListeners();
      resolveInitialConnect({
        initialized: false,
        degraded: true,
        error: lastPresenceSyncError
      });
    }
  }, initTimeoutMs);
  return initialPromise;
}

export const initPresence = initPresenceEngine;

function stopPresenceEngineLoops() {
  connectionGeneration += 1;
  syncInFlightPromise = null;
  sessionSyncedToDb = false;
  isCloudConnected = false;
  presenceSyncState = "idle";
  if (initTimeoutHandle) {
    clearTimeout(initTimeoutHandle);
    initTimeoutHandle = null;
  }
  if (connectedUnsubscribe) {
    try { connectedUnsubscribe(); } catch (e) {}
    connectedUnsubscribe = null;
  }
  if (presenceHeartbeatInterval) {
    clearInterval(presenceHeartbeatInterval);
    presenceHeartbeatInterval = null;
  }
  if (inactivityTimer) {
    clearTimeout(inactivityTimer);
    inactivityTimer = null;
  }
}

/**
 * Checks and rotates the prior page's sessionId during page reload so an old WebSocket's
 * delayed onDisconnect().remove() never races with or deletes the newly reloaded session,
 * while still honoring any Admin termination flag set on the prior sessionId.
 * @param {string} uid
 * @returns {Promise<{terminated: boolean, rotated?: boolean}>}
 */
export async function prepareReloadSessionId(uid) {
  if (!uid) return { terminated: false };
  const prevSid = currentSessionId || sessionStorage.getItem("pwsh_session_id");
  if (!prevSid) return { terminated: false };
  if (terminatedSessionIds.has(prevSid)) return { terminated: true };

  const database = getFirebaseDb();
  if (database) {
    try {
      const prevRef = ref(database, `presence/${uid}/${prevSid}`);
      const prevSnap = await get(prevRef);
      if (prevSnap && typeof prevSnap.exists === "function" && prevSnap.exists()) {
        const val = prevSnap.val();
        if (val && val.terminated === true) {
          terminatedSessionIds.add(prevSid);
          return { terminated: true };
        }
        await remove(prevRef).catch(() => {});
      }
    } catch (e) {}
  }

  currentSessionId = null;
  try {
    sessionStorage.removeItem("pwsh_session_id");
  } catch (e) {}
  getSessionId();
  return { terminated: false, rotated: true };
}

/**
 * Registers the authenticated user's session engine & termination listener under /presence/{uid}/{sessionId}.
 * Delegates all RTDB creation/reconnection writes to initPresenceEngine() to avoid duplicate writes.
 * @param {string} username
 * @param {string|null} explicitUid
 */
export async function updatePresenceUser(username, explicitProfileId = null, explicitWriterUid = null, options = {}) {
  const uid = resolveAuthenticatedProfileId(explicitProfileId);
  const writerUid = resolveAuthenticatedWriterUid(explicitWriterUid);
  if (!uid || !username) return { initialized: false };

  const res = await initPresenceEngine(uid, username, writerUid, options);
  if (!res || !res.terminated) {
    setupTerminationListener(uid);
  }
  return res;
}

/**
 * Removes the current authenticated user's presence session BEFORE revoking grant.
 * Clears local session ID so a terminated session ID is never recycled or recreated.
 * Resolves cleanly even if offline or timed out so logout never stalls.
 * @param {string|null} explicitProfileId
 */
export async function removeCurrentPresence(explicitProfileId = null) {
  const uid = resolveAuthenticatedProfileId(explicitProfileId);
  const sessionId = currentSessionId || sessionStorage.getItem("pwsh_session_id");

  sessionLocallyTerminated = true;
  if (sessionId) {
    terminatedSessionIds.add(sessionId);
  }

  teardownTerminationListener();
  stopPresenceEngineLoops();

  activePresenceUid = null;
  activePresenceWriterUid = null;
  activePresenceRole = null;
  cachedPresenceMap = {};
  sessionIdToUid.clear();
  currentSessionId = null;
  try {
    sessionStorage.removeItem("pwsh_session_id");
  } catch (e) {}

  const database = getFirebaseDb();
  if (!database || !uid || !sessionId) {
    return { removed: false, offline: true };
  }

  try {
    const userPresenceRef = ref(database, `presence/${uid}/${sessionId}`);
    try {
      const disconn = onDisconnect(userPresenceRef);
      if (disconn && typeof disconn.cancel === "function") {
        await disconn.cancel().catch(() => {});
      }
    } catch (e) {}

    await Promise.race([
      remove(userPresenceRef),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Presence cleanup timeout")), 1500))
    ]);
    return { removed: true };
  } catch (err) {
    return { removed: false, error: err && err.message };
  }
}

export function resetPresenceToAnonymous() {
  return removeCurrentPresence();
}

/**
 * Listens to this session's presence record (/presence/{profileId}/{sessionId}) AND
 * `/accounts/{profileId}/public` for remote termination, password resets, or revocation.
 */
export function setupTerminationListener(explicitProfileId = null) {
  teardownTerminationListener();

  const database = getFirebaseDb();
  const sessionId = getSessionId();
  const uid = resolveAuthenticatedProfileId(explicitProfileId);
  const authUser = sessionStorage.getItem("auth_user");
  if (!database || !sessionId || !uid || !authUser || terminatedSessionIds.has(sessionId)) return;

  let isInitialized = false;
  let initialAuthVersion = null;
  const userPresenceRef = ref(database, `presence/${uid}/${sessionId}`);
  const accountPublicRef = ref(database, `accounts/${uid}/public`);

  try {
    accountRevocationUnsubscribe = onValue(accountPublicRef, (snap) => {
      const pub = (snap && typeof snap.exists === "function" && snap.exists()) ? snap.val() : null;
      if (!pub) {
        if (isInitialized && !revocationInFlightPromise && !sessionLocallyTerminated) {
          handleRemoteTermination("Account access revoked by administrator.", { source: "accountDeleted", uid, sessionId });
        }
        return;
      }
      const rotState = getSelfCredentialRotationState();
      if (rotState && rotState.profileId === uid && typeof rotState.expectedAuthVersion === "number" && Number(pub.authVersion) === Number(rotState.expectedAuthVersion)) {
        initialAuthVersion = Number(pub.authVersion);
      }
      if (rotState && rotState.inProgress && rotState.profileId === uid) {
        return;
      }
      if (initialAuthVersion === null && typeof pub.authVersion === "number") {
        initialAuthVersion = pub.authVersion;
      }
      if (pub.active !== true || pub.mustChangePassword === true || (initialAuthVersion !== null && Number(pub.authVersion) !== Number(initialAuthVersion))) {
        handleRemoteTermination("Session ended: Credentials were rotated or reset.", { source: "accountCredentialChanged", uid, sessionId });
      }
    }, (err) => {
      if (isPermissionDeniedError(err)) {
        handlePresenceAuthorizationLoss({
          err,
          source: "accountListenerDenied",
          uid,
          sessionId,
          reason: "Session ended: Credentials were rotated or account access was revoked."
        });
      }
    });
  } catch (e) {}

  try {
    terminationUnsubscribe = onValue(userPresenceRef, async (snap) => {
      const val = snap && typeof snap.val === "function" ? snap.val() : null;
      if (val !== null) {
        isInitialized = true;
        if (val.terminated === true) {
          handleRemoteTermination(undefined, { source: "terminationFlag", uid, sessionId });
        }
      } else if (isInitialized && !revocationInFlightPromise && !sessionLocallyTerminated && !terminatedSessionIds.has(sessionId)) {
        // Distinguish /remove-user or credential rotation from temporary server onDisconnect cleanup
        try {
          const profSnap = await get(accountPublicRef);
          const pub = (profSnap && typeof profSnap.exists === "function" && profSnap.exists()) ? profSnap.val() : null;
          if (!pub || pub.active !== true || pub.mustChangePassword === true) {
            handleRemoteTermination("Account access revoked by administrator.", { source: "profileMissing", uid, sessionId });
          }
        } catch (err) {
          if (isPermissionDeniedError(err)) {
            handlePresenceAuthorizationLoss({
              err,
              source: "profileLookupPermissionDenied",
              uid,
              sessionId,
              reason: "Session ended: Credentials were rotated or account access was revoked."
            });
          }
        }
      }
    }, (err) => {
      console.debug("[Presence] Termination listener error:", err && err.code, err && err.message);
      if (isPermissionDeniedError(err)) {
        handlePresenceAuthorizationLoss({
          err,
          source: "terminationListenerError",
          uid,
          sessionId,
          reason: "Account access revoked or session invalidated."
        });
      }
    });
  } catch (err) {}
}

export function teardownTerminationListener() {
  if (terminationUnsubscribe) {
    try {
      terminationUnsubscribe();
    } catch (e) {}
    terminationUnsubscribe = null;
  }
  if (accountRevocationUnsubscribe) {
    try {
      accountRevocationUnsubscribe();
    } catch (e) {}
    accountRevocationUnsubscribe = null;
  }
}

/**
 * Shared idempotent fail-closed invalidation runner used whenever presence authorization
 * is definitively lost (PERMISSION_DENIED) or Admin terminates/revokes the active session.
 */
function invalidateSessionFailClosed({
  source = "unknown",
  reason = "Session ended: Access to the current session was revoked or is no longer valid.",
  uid = null,
  sessionId = null
} = {}) {
  const sid = sessionId || currentSessionId || (typeof sessionStorage !== "undefined" ? sessionStorage.getItem("pwsh_session_id") : null) || "__active__";
  if (revocationInFlightPromise) {
    return revocationInFlightPromise;
  }
  if (sessionLocallyTerminated || revokedSessionKeys.has(sid) || (sid !== "__active__" && terminatedSessionIds.has(sid))) {
    return Promise.resolve({ handled: false, alreadyHandled: true });
  }

  revocationHandlingCount += 1;
  revokedSessionKeys.add(sid);
  if (sid !== "__active__") {
    terminatedSessionIds.add(sid);
  }
  sessionLocallyTerminated = true;
  activePresenceUid = null;
  activePresenceRole = null;

  stopPresenceEngineLoops();
  teardownTerminationListener();
  unsubscribeFromPresence();
  if (typeof document !== "undefined") {
    hidePresenceWidget();
  }

  const hasTerminal = typeof window !== "undefined" && window.__pwshTerminal;
  if (hasTerminal && typeof window.__pwshTerminal.beginAuthLockout === "function") {
    window.__pwshTerminal.beginAuthLockout();
  }

  revocationInFlightPromise = (async () => {
    if (hasTerminal && typeof window.__pwshTerminal.logout === "function") {
      await window.__pwshTerminal.logout(reason);
    } else {
      clearSession();
      await removeCurrentPresence(uid);
      await signOutTerminalUser();
    }
    return { handled: true, source };
  })().finally(() => {
    revocationInFlightPromise = null;
  });

  return revocationInFlightPromise;
}

/**
 * Shared handler for confirmed PERMISSION_DENIED on the user's presence path.
 * Ignores non-permission errors (network loss, disconnects, timeouts).
 */
export function handlePresenceAuthorizationLoss({
  err = null,
  source = "unknown",
  uid = null,
  sessionId = null,
  reason = null
} = {}) {
  const rotState = getSelfCredentialRotationState();
  if (rotState && rotState.inProgress && (!uid || rotState.profileId === uid)) {
    return Promise.resolve({ handled: false, ignored: true, selfRotating: true });
  }
  if (err && !isPermissionDeniedError(err)) {
    return Promise.resolve({ handled: false, ignored: true });
  }
  const effectiveReason = reason || (
    source === "heartbeatUpdate"
      ? "Session ended: Access to the current session was revoked or is no longer valid."
      : "Account access revoked by administrator."
  );
  return invalidateSessionFailClosed({
    source,
    reason: effectiveReason,
    uid,
    sessionId
  });
}

function handleRemoteTermination(reason = "Session ended: This session was terminated remotely by an administrator.", meta = {}) {
  return invalidateSessionFailClosed({
    source: meta.source || "remoteTermination",
    reason,
    uid: meta.uid || null,
    sessionId: meta.sessionId || null
  });
}

/**
 * Normalizes nested /presence/{uid}/{sessionId} (Admin) or /presence/{uid} (User)
 * into a flat map { [sessionId]: { uid, sessionId, ... } } for uniform rendering.
 */
export function normalizePresenceSnapshot(rawVal, role = "USER", myUid = null) {
  const flat = {};
  sessionIdToUid.clear();
  if (!rawVal || typeof rawVal !== "object") return flat;

  const isLeafSession = (obj) =>
    obj && typeof obj === "object" && (
      typeof obj.user === "string" ||
      typeof obj.status === "string" ||
      typeof obj.device === "string" ||
      typeof obj.loginTime === "number" ||
      typeof obj.timestamp === "number"
    );

  for (const [k, v] of Object.entries(rawVal)) {
    if (!v || typeof v !== "object") continue;
    if (isLeafSession(v)) {
      const resolvedUid = v.profileId || v.uid || myUid || null;
      if (resolvedUid) sessionIdToUid.set(k, resolvedUid);
      flat[k] = { sessionId: k, uid: resolvedUid, profileId: resolvedUid, ...v };
    } else if (role === "ADMIN") {
      // Nested profileId -> { sessionId -> sessionObj }
      for (const [sid, sess] of Object.entries(v)) {
        if (sess && typeof sess === "object") {
          const resolvedUid = sess.profileId || sess.uid || k;
          sessionIdToUid.set(sid, resolvedUid);
          flat[sid] = { sessionId: sid, uid: resolvedUid, profileId: resolvedUid, ...sess };
        }
      }
    }
  }
  return flat;
}

/**
 * Resolves target { uid, sessionId } from full session ID or unique suffix.
 */
export async function resolveSessionTarget(sessionQuery, currentRole = null, currentUid = null) {
  const q = String(sessionQuery || "").trim();
  if (!q) return null;

  const searchMap = (flatMap) => {
    if (flatMap[q] && flatMap[q].uid) {
      return { uid: flatMap[q].uid, sessionId: q };
    }
    const suffixMatches = [];
    for (const [sid, sess] of Object.entries(flatMap)) {
      if (sid.endsWith(q) && sess && sess.uid) {
        suffixMatches.push({ uid: sess.uid, sessionId: sid });
      }
    }
    if (suffixMatches.length === 1) return suffixMatches[0];
    return null;
  };

  const cachedHit = searchMap(cachedPresenceMap);
  if (cachedHit) return cachedHit;

  const database = getFirebaseDb();
  if (!database) return null;

  const role = currentRole || activePresenceRole || sessionStorage.getItem("auth_role") || "USER";
  const uid = currentUid || resolveAuthenticatedUid();

  try {
    if (role === "ADMIN") {
      const snap = await get(ref(database, "presence"));
      if (snap && snap.exists()) {
        const normalized = normalizePresenceSnapshot(snap.val(), "ADMIN", uid);
        return searchMap(normalized);
      }
    } else if (uid) {
      const snap = await get(ref(database, `presence/${uid}`));
      if (snap && snap.exists()) {
        const normalized = normalizePresenceSnapshot(snap.val(), "USER", uid);
        return searchMap(normalized);
      }
    }
  } catch (e) {}

  return null;
}

/**
 * Terminates an existing session by setting ONLY its `terminated` child field to true.
 * Security rules allow ADMIN on any existing session, and USER on their own session.
 * @param {string} targetSessionId
 * @param {string|null} explicitUid
 * @returns {Promise<{success: boolean, error?: string}>}
 */
export async function terminateSession(targetSessionId, explicitUid = null) {
  if (!targetSessionId) {
    return { success: false, error: "Missing session ID" };
  }
  const database = getFirebaseDb();
  if (!database) {
    console.warn("[Presence] Cannot terminate session: Database unavailable.");
    return { success: false, error: "Database unavailable (offline)" };
  }

  let uid = explicitUid || sessionIdToUid.get(targetSessionId) || (cachedPresenceMap[targetSessionId] && cachedPresenceMap[targetSessionId].uid) || null;
  let resolvedSid = targetSessionId;

  if (!uid) {
    const resolved = await resolveSessionTarget(targetSessionId);
    if (resolved) {
      uid = resolved.uid;
      resolvedSid = resolved.sessionId;
    }
  }

  if (!uid) {
    return { success: false, error: `Session '${targetSessionId}' not found or inaccessible.` };
  }

  try {
    const terminatedFlagRef = ref(database, `presence/${uid}/${resolvedSid}/terminated`);
    await set(terminatedFlagRef, true);
    return { success: true, uid, sessionId: resolvedSid };
  } catch (err) {
    console.warn("[Presence] Failed to terminate session:", err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Terminates all active sessions belonging to a specific user UID (Admin capability).
 * Writes ONLY `terminated: true` to each existing session child field.
 * @param {string} targetUid
 * @returns {Promise<{success: boolean, terminatedCount: number, error?: string}>}
 */
export async function terminateAllSessionsForUid(targetUid) {
  if (!targetUid) {
    return { success: false, terminatedCount: 0, error: "Missing target UID." };
  }
  const database = getFirebaseDb();
  if (!database) {
    return { success: false, terminatedCount: 0, error: "Database unavailable (offline)." };
  }

  try {
    const snap = await get(ref(database, `presence/${targetUid}`));
    if (!snap || typeof snap.exists !== "function" || !snap.exists()) {
      return { success: true, terminatedCount: 0 };
    }
    const sessions = snap.val() || {};
    const tasks = [];
    for (const [sid, sess] of Object.entries(sessions)) {
      if (sess && !sess.terminated) {
        tasks.push(set(ref(database, `presence/${targetUid}/${sid}/terminated`), true));
      }
    }
    await Promise.all(tasks);
    return { success: true, terminatedCount: tasks.length };
  } catch (err) {
    return { success: false, terminatedCount: 0, error: err.message };
  }
}

/**
 * Terminates all sessions belonging to a username or UID (Admin capability).
 */
export async function terminateAllSessionsForUser(userKey, knownProfiles = null) {
  if (!userKey) return { success: false, terminatedCount: 0, error: "Missing username." };
  const lower = userKey.trim().toLowerCase();
  const database = getFirebaseDb();
  if (!database) {
    return { success: false, terminatedCount: 0, error: "Database unavailable (offline)." };
  }

  const targetUids = new Set();
  const profiles = knownProfiles || cachedUserProfiles || {};
  for (const [uid, prof] of Object.entries(profiles)) {
    if (prof && typeof prof.username === "string" && prof.username.trim().toLowerCase() === lower) {
      targetUids.add(uid);
    }
  }

  for (const sess of Object.values(cachedPresenceMap || {})) {
    if (sess && sess.uid && typeof sess.user === "string" && sess.user.trim().toLowerCase() === lower && !sess.terminated) {
      targetUids.add(sess.uid);
    }
  }

  if (targetUids.size === 0) {
    try {
      const snap = await get(ref(database, "presence"));
      if (snap && snap.exists()) {
        const tree = snap.val() || {};
        for (const [uidKey, userSessions] of Object.entries(tree)) {
          if (userSessions && typeof userSessions === "object") {
            for (const sess of Object.values(userSessions)) {
              if (sess && typeof sess.user === "string" && sess.user.trim().toLowerCase() === lower) {
                targetUids.add(uidKey);
              }
            }
          }
        }
      }
    } catch (e) {}
  }

  let total = 0;
  for (const uid of targetUids) {
    const res = await terminateAllSessionsForUid(uid);
    if (!res.success) {
      return { success: false, terminatedCount: total, error: res.error };
    }
    total += res.terminatedCount;
  }
  return { success: true, terminatedCount: total };
}

/**
 * Removes all presence records under /presence/{uid} (Admin cleanup during /remove-user).
 * @param {string} targetUid
 */
export async function removeUserPresenceTree(targetUid) {
  if (!targetUid) return { success: false, error: "Missing UID." };
  const database = getFirebaseDb();
  if (!database) return { success: false, error: "Database unavailable (offline)." };
  let timeoutId = null;
  try {
    await Promise.race([
      remove(ref(database, `presence/${targetUid}`)),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("Presence cleanup timeout")), 2500);
      })
    ]);
    return { success: true };
  } catch (err) {
    return { success: false, error: err && err.message ? err.message : "Database write failed." };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

/**
 * Fetches currently visible sessions based on caller role:
 * ADMIN reads /presence; USER reads /presence/{auth.uid}.
 */
export async function fetchVisibleSessions(explicitUid = null, explicitRole = null) {
  const uid = resolveAuthenticatedUid(explicitUid);
  const role = explicitRole || activePresenceRole || sessionStorage.getItem("auth_role") || "USER";
  if (!uid) return { success: false, error: "Not authenticated.", sessions: {} };

  const database = getFirebaseDb();
  if (!database) {
    return { success: true, sessions: cachedPresenceMap, offline: true };
  }

  try {
    const targetRef = role === "ADMIN" ? ref(database, "presence") : ref(database, `presence/${uid}`);
    const snap = await get(targetRef);
    const raw = (snap && typeof snap.exists === "function" && snap.exists()) ? (snap.val() || {}) : {};
    const flat = normalizePresenceSnapshot(raw, role, uid);
    cachedPresenceMap = flat;
    return { success: true, sessions: flat };
  } catch (err) {
    return { success: false, error: err.message || "Permission denied.", sessions: {} };
  }
}

/**
 * Detaches the real-time presence listener from Firebase
 */
export function unsubscribeFromPresence() {
  if (typeof activeUnsubscribe === "function") {
    try {
      activeUnsubscribe();
    } catch (e) {}
    activeUnsubscribe = null;
  }
  currentSubscribedKey = null;
  activePresenceRole = null;
  presenceListeners = [];
  cachedUserProfiles = {};
}

function setDisplayStyle(el, value, important = false) {
  if (!el || !el.style) return;
  if (typeof el.style.setProperty === "function") {
    el.style.setProperty("display", value, important ? "important" : "");
  } else {
    el.style.display = value;
  }
}

export function hidePresenceWidget() {
  const container = document.getElementById("presenceWidgetContainer");
  const widget = document.getElementById("livePresenceWidget");
  const popover = document.getElementById("presencePopover");
  if (container) {
    container.classList.remove("authenticated");
    setDisplayStyle(container, "none", true);
  }
  if (widget) {
    setDisplayStyle(widget, "none", true);
  }
  if (popover) {
    popover.classList.remove("visible", "pinned");
    setDisplayStyle(popover, "none", true);
  }
}

export function showPresenceWidget() {
  const container = document.getElementById("presenceWidgetContainer");
  const widget = document.getElementById("livePresenceWidget");
  const popover = document.getElementById("presencePopover");
  if (container) {
    container.classList.add("authenticated");
    if (container.style && typeof container.style.removeProperty === "function") {
      container.style.removeProperty("display");
    }
    container.style.display = "inline-flex";
  }
  if (widget) {
    if (widget.style && typeof widget.style.removeProperty === "function") {
      widget.style.removeProperty("display");
    }
    widget.style.display = "inline-flex";
  }
  if (popover) {
    popover.style.removeProperty("display");
  }
}

/**
 * Subscribes to real-time presence changes.
 * ADMIN: listens to /presence. USER: listens only to /presence/{uid}.
 */
export function subscribeToPresence(callback, explicitUid = null, explicitRole = null) {
  if (typeof callback !== "function") return false;
  const uid = resolveAuthenticatedUid(explicitUid);
  const role = explicitRole || sessionStorage.getItem("auth_role") || "USER";
  const normalizedRole = role === "ADMIN" ? "ADMIN" : "USER";
  const subKey = uid ? `${uid}:${normalizedRole}` : null;

  if (subKey && activeUnsubscribe && currentSubscribedKey === subKey && presenceListeners.includes(callback)) {
    return false;
  }

  if (activeUnsubscribe) {
    unsubscribeFromPresence();
  }
  presenceListeners.push(callback);
  activePresenceRole = normalizedRole;
  currentSubscribedKey = subKey;

  if (!uid) {
    cachedPresenceMap = {};
    callback({}, 0);
    return false;
  }

  const database = getFirebaseDb();

  if (!database) {
    presenceSyncState = "offline";
    cachedPresenceMap = {};
    callback({}, 0);
    return true;
  }

  const presenceRef = activePresenceRole === "ADMIN"
    ? ref(database, "presence")
    : ref(database, `presence/${uid}`);

  try {
    activeUnsubscribe = onValue(presenceRef, (snap) => {
      const val = snap && typeof snap.val === "function" ? (snap.val() || {}) : {};
      const flat = normalizePresenceSnapshot(val, activePresenceRole, uid);
      cachedPresenceMap = flat;
      const nonTerminated = Object.values(flat).filter(s => s && !s.terminated);
      callback(flat, nonTerminated.length);
    }, (error) => {
      if (isPermissionDeniedError(error)) {
        handlePresenceAuthorizationLoss({
          err: error,
          source: "subscriptionError",
          uid,
          reason: "Account access revoked by administrator."
        });
        return;
      }
      presenceSyncState = "degraded";
      lastPresenceSyncError = sanitizePresenceSyncError(error);
      console.warn("[Presence] Subscription degraded:", lastPresenceSyncError);
      cachedPresenceMap = {};
      callback({}, 0);
    });
  } catch (err) {
    presenceSyncState = "degraded";
    lastPresenceSyncError = sanitizePresenceSyncError(err);
    console.warn("[Presence] Subscription setup degraded:", lastPresenceSyncError);
    cachedPresenceMap = {};
    callback({}, 0);
  }
  return true;
}

export function getCachedPresenceMap() {
  return cachedPresenceMap;
}

export function setCachedPresenceMap(map) {
  cachedPresenceMap = map || {};
  sessionIdToUid.clear();
  for (const [sid, sess] of Object.entries(cachedPresenceMap)) {
    if (sess && sess.uid) {
      sessionIdToUid.set(sid, sess.uid);
    }
  }
}

/**
 * Renders the multi-session grouped presence roster and dropdown UI
 */
export function updatePresenceUI(presenceMap, totalCount) {
  const countText = document.getElementById("presenceCountText");
  const activeSection = document.getElementById("presenceActiveSection");
  const offlineSection = document.getElementById("presenceOfflineSection");

  const currentSessionId = getSessionId();
  const currentUser = (sessionStorage.getItem("auth_user") || "").trim();
  const currentRole = (sessionStorage.getItem("auth_role") || "").trim();
  const isAdmin = currentRole === "ADMIN";

  const activeSessionsList = Object.entries(presenceMap || {})
    .filter(([sid, s]) => s && !s.terminated)
    .map(([sid, s]) => ({ sessionId: sid, ...s }));

  const activeCount = activeSessionsList.length;

  if (countText) {
    let label;
    if (sessionSyncedToDb && isCloudConnected) {
      label = isAdmin
        ? `${activeCount} Live ${activeCount === 1 ? 'Session' : 'Sessions'}`
        : `${activeCount} Own ${activeCount === 1 ? 'Session' : 'Sessions'}`;
    } else if (presenceSyncState === "disconnected") {
      label = "Reconnecting (Local)";
    } else if (presenceSyncState === "degraded" || presenceSyncState === "offline") {
      label = "Sync Degraded (Local)";
    } else {
      label = "Syncing Presence...";
    }
    countText.textContent = label;
  }

  if (activeSection) {
    const userGroups = new Map();
    const activeHandles = new Set();

    for (const sess of activeSessionsList) {
      const rawUser = (sess && sess.user && typeof sess.user === "string") ? sess.user : "unknown";
      const key = rawUser.toLowerCase();
      activeHandles.add(key);

      if (!userGroups.has(key)) {
        userGroups.set(key, {
          displayUser: rawUser,
          uid: sess.uid || null,
          sessions: []
        });
      }
      userGroups.get(key).sessions.push(sess);
    }

    if (userGroups.size === 0) {
      activeSection.innerHTML = `<div class="presence-item" style="color: #666666;">No active sessions</div>`;
    } else {
      let activeHtml = "";
      for (const [userKey, group] of userGroups.entries()) {
        const sessCount = group.sessions.length;
        const isExpanded = expandedUsers.has(userKey);
        const isTargetViewer = userKey === currentUser.toLowerCase();

        const hasActiveSession = group.sessions.some(s => {
          const st = (s.sessionId === currentSessionId) ? currentSessionStatus : s.status;
          return st === "active";
        });
        const overallStatus = hasActiveSession ? "active" : "idle";
        const statusLabel = overallStatus === "idle" ? " (Idle)" : "";

        if (sessCount === 1) {
          const sess = group.sessions[0];
          const isThisSession = sess && sess.sessionId === currentSessionId;
          const deviceLabel = sess ? (sess.device || (sess.sessionId ? sess.sessionId.slice(-8) : "Session")) : "";
          const sessStatus = isThisSession ? currentSessionStatus : (sess ? (sess.status === "active" ? "active" : "idle") : overallStatus);
          const sessDot = `<span class="presence-status-dot status-dot ${sessStatus}">[●]</span>`;

          if (isThisSession) {
            activeHtml += `
              <div class="presence-user-group">
                <div class="presence-user-row presence-item">
                  <span class="presence-toggle-slot"><span class="presence-toggle-spacer"></span></span>
                  ${sessDot}
                  <span class="presence-user-name">${escapeHTML(group.displayUser)}</span>
                  <span class="presence-device-tag">${escapeHTML(deviceLabel)}</span>
                  <span class="session-current-badge">${sessStatus === "active" ? "(this session)" : "(this session, Idle)"}</span>
                </div>
              </div>`;
          } else if (isAdmin || isTargetViewer) {
            const idleTag = sessStatus === "idle" ? `<span class="session-status-tag idle" style="color: #e5c07b; font-size: 10px; margin-left: 2px;">(Idle)</span>` : "";
            activeHtml += `
              <div class="presence-user-group">
                <div class="presence-user-row presence-item">
                  <span class="presence-toggle-slot"><span class="presence-toggle-spacer"></span></span>
                  ${sessDot}
                  <span class="presence-user-name">${escapeHTML(group.displayUser)}</span>
                  <span class="presence-device-tag">${escapeHTML(deviceLabel)}</span>
                  ${idleTag}
                  <button class="end-session-btn" data-session-id="${escapeHTML(sess.sessionId)}" data-uid="${escapeHTML(sess.uid || '')}" title="Terminate session remotely">[End Session]</button>
                </div>
              </div>`;
          }
        } else {
          const canEndAll = isAdmin && !isTargetViewer;
          const endAllBtnHtml = canEndAll
            ? `<button class="end-all-btn" data-user="${escapeHTML(userKey)}" title="Terminate all sessions for ${escapeHTML(group.displayUser)}">[End All]</button>`
            : "";

          const deviceCounts = new Map();
          for (const s of group.sessions) {
            const dev = s.device || (s.sessionId ? s.sessionId.slice(-8) : "Session");
            deviceCounts.set(dev, (deviceCounts.get(dev) || 0) + 1);
          }
          const deviceSeen = new Map();

          let subItemsHtml = "";
          for (let idx = 0; idx < group.sessions.length; idx++) {
            const sess = group.sessions[idx];
            const isThisSession = sess.sessionId === currentSessionId;
            const baseDevice = sess.device || (sess.sessionId ? sess.sessionId.slice(-8) : "Session");
            const seenCount = (deviceSeen.get(baseDevice) || 0) + 1;
            deviceSeen.set(baseDevice, seenCount);
            const isDuplicate = (deviceCounts.get(baseDevice) || 0) > 1;
            const deviceLabel = isDuplicate && seenCount > 1 ? `${baseDevice} (Session ${seenCount})` : baseDevice;

            const isLast = idx === group.sessions.length - 1;
            const branchChar = isLast ? "└── " : "├── ";
            const branchSpan = `<span class="presence-tree-branch">${branchChar}</span>`;
            const sessStatus = isThisSession ? currentSessionStatus : (sess.status === "active" ? "active" : "idle");
            const sessDot = `<span class="presence-status-dot status-dot ${sessStatus}">[●]</span>`;

            if (isThisSession) {
              subItemsHtml += `
                <div class="presence-subsession-row presence-sub-item">
                  ${branchSpan}
                  ${sessDot}
                  <span class="session-device">${escapeHTML(deviceLabel)}</span>
                  <span class="session-current-badge">${sessStatus === "active" ? "(this session)" : "(this session, Idle)"}</span>
                </div>`;
            } else {
              const canEnd = isAdmin || (isTargetViewer && !isThisSession);
              const statusTag = sessStatus === "idle"
                ? `<span class="session-status-tag idle" style="color: #e5c07b; font-size: 10px;">(Idle)</span>`
                : "";

              subItemsHtml += `
                <div class="presence-subsession-row presence-sub-item">
                  ${branchSpan}
                  ${sessDot}
                  <span class="session-device">${escapeHTML(deviceLabel)}</span>
                  ${statusTag}
                  ${canEnd ? `<button class="end-session-btn" data-session-id="${escapeHTML(sess.sessionId)}" data-uid="${escapeHTML(sess.uid || '')}" title="Terminate session remotely">[End Session]</button>` : ''}
                </div>`;
            }
          }

          activeHtml += `
            <div class="presence-user-group">
              <div class="presence-user-row presence-item">
                <span class="presence-toggle-slot"><span class="presence-toggle-btn" data-user="${escapeHTML(userKey)}" role="button" tabindex="0">${isExpanded ? '[▲]' : '[▼]'}</span></span>
                <span class="presence-status-dot status-dot ${overallStatus}">[●]</span>
                <span class="presence-user-name">${escapeHTML(group.displayUser)}</span>
                <span class="presence-session-count" style="color: #888888; font-size: 11px;">(${sessCount})</span>${statusLabel}
                ${endAllBtnHtml}
              </div>
              ${isExpanded ? `<div class="presence-sub-sessions">${subItemsHtml}</div>` : ''}
            </div>`;
        }
      }
      activeSection.innerHTML = activeHtml;
    }

    if (offlineSection) {
      if (isAdmin && Object.keys(cachedUserProfiles || {}).length > 0) {
        let offlineHtml = "";
        for (const prof of Object.values(cachedUserProfiles)) {
          if (prof && typeof prof.username === "string" && !activeHandles.has(prof.username.trim().toLowerCase())) {
            offlineHtml += `
              <div class="presence-offline-row presence-item">
                <span class="presence-toggle-slot"><span class="presence-toggle-spacer"></span></span>
                <span class="presence-status-dot status-dot offline">[○]</span>
                <span class="presence-user-name" style="color: #777777;">${escapeHTML(prof.username)} - Offline</span>
              </div>`;
          }
        }
        offlineSection.innerHTML = offlineHtml || `<div class="presence-item" style="color:#555555;">All provisioned users online</div>`;
      } else if (!isAdmin) {
        offlineSection.innerHTML = `<div class="presence-item" style="color:#555555;">Scoped view: own active sessions only</div>`;
      } else {
        offlineSection.innerHTML = "";
      }
    }
  }
}

export function setupPopoverEvents() {
  if (popoverEventsInitialized) return;
  popoverEventsInitialized = true;

  const widget = document.getElementById("livePresenceWidget");
  const popover = document.getElementById("presencePopover");
  const activeSection = document.getElementById("presenceActiveSection");

  if (!popover || !widget) return;

  widget.addEventListener("click", (e) => {
    e.stopPropagation();
    popover.classList.toggle("pinned");
    if (popover.classList.contains("pinned")) {
      popover.classList.add("visible");
    } else {
      popover.classList.remove("visible");
    }
  });

  popover.addEventListener("click", (e) => {
    e.stopPropagation();
    const closeBtn = e.target.closest("#closePresencePopover") || e.target.closest(".popover-close-btn");
    if (closeBtn) {
      popover.classList.remove("pinned", "visible");
      return;
    }
    popover.classList.add("pinned");
  });

  if (activeSection) {
    activeSection.addEventListener("click", async (e) => {
      const toggle = e.target.closest(".presence-toggle-btn");
      if (toggle) {
        e.stopPropagation();
        const user = toggle.getAttribute("data-user");
        if (expandedUsers.has(user)) {
          expandedUsers.delete(user);
        } else {
          expandedUsers.add(user);
        }
        updatePresenceUI(cachedPresenceMap, Object.keys(cachedPresenceMap).length);
        return;
      }

      const endBtn = e.target.closest(".end-session-btn");
      if (endBtn) {
        e.stopPropagation();
        const sid = endBtn.getAttribute("data-session-id");
        const targetUid = endBtn.getAttribute("data-uid") || null;
        if (sid) {
          endBtn.disabled = true;
          endBtn.textContent = "[Ending...]";
          await terminateSession(sid, targetUid);
        }
        return;
      }

      const endAllBtn = e.target.closest(".end-all-btn");
      if (endAllBtn) {
        e.stopPropagation();
        const targetUser = endAllBtn.getAttribute("data-user");
        if (targetUser) {
          endAllBtn.disabled = true;
          endAllBtn.textContent = "[Ending All...]";
          await terminateAllSessionsForUser(targetUser);
        }
        return;
      }
    });
  }

  document.addEventListener("click", (e) => {
    if (!e.target.closest("#presenceWidgetContainer")) {
      popover.classList.remove("pinned", "visible");
    }
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (popover.classList.contains("pinned") || popover.classList.contains("visible")) {
        popover.classList.remove("pinned", "visible");
      }
    }
  });
}
