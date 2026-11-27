import { 
  getRepositoryIndex, 
  getOfflineFallback, 
  loadCachedIndex, 
  getCacheStatus, 
  REPO_CONFIG 
} from './api.js';
import { Terminal } from './terminal.js';
import { 
  initPresenceEngine, 
  prepareReloadSessionId,
  setupTerminationListener,
  teardownTerminationListener,
  subscribeToPresence, 
  unsubscribeFromPresence,
  showPresenceWidget,
  hidePresenceWidget,
  updatePresenceUI,
  setupPopoverEvents,
  setCachedUserProfiles,
  getCachedPresenceMap
} from './presence.js';
import {
  getCurrentSession,
  waitForAuthReady,
  validateUserProfile,
  signOutTerminalUser,
  fetchAllUserProfiles,
  purgeLegacyLocalAuthStorage
} from './auth.js';
import { initLocalVfs, mountLocalDirectory } from './local_vfs.js';

export { updatePresenceUI };

export function startPresenceSubscription(profileId = null, role = null) {
  const effectiveProfileId = profileId || sessionStorage.getItem("auth_profile_id") || sessionStorage.getItem("auth_uid");
  const effectiveRole = role || sessionStorage.getItem("auth_role") || "USER";
  if (!effectiveProfileId) {
    hidePresenceWidget();
    return;
  }
  showPresenceWidget();
  const didStart = subscribeToPresence(updatePresenceUI, effectiveProfileId, effectiveRole);

  if (didStart && effectiveRole === "ADMIN") {
    fetchAllUserProfiles().then((res) => {
      if (res && res.success && res.profiles) {
        setCachedUserProfiles(res.profiles);
        const curMap = getCachedPresenceMap();
        updatePresenceUI(curMap, Object.keys(curMap).length);
      }
    }).catch(() => {});
  }
}

export function stopPresenceSubscription() {
  teardownTerminationListener();
  hidePresenceWidget();
  unsubscribeFromPresence();
}

window.__startPresenceSubscription = startPresenceSubscription;
window.__stopPresenceSubscription = stopPresenceSubscription;

async function initApp() {
  const elements = {
    output: document.getElementById("outputHistory"),
    input: document.getElementById("cliInput"),
    suggestions: document.getElementById("suggestionBox"),
    actions: document.getElementById("actionBox"),
    viewport: document.getElementById("terminalViewport"),
    window: document.getElementById("terminalWindow"),
    grepWarningBox: document.getElementById("grepWarningBox"),
    grepResultsBox: document.getElementById("grepResultsBox"),
    grepActionBox: document.getElementById("grepActionBox"),
    unifiedPanel: document.getElementById("unifiedAssistantPanel"),
    statusText: document.getElementById("statusText"),
    statusCount: document.getElementById("statusCount"),
    statusIndicator: document.getElementById("statusIndicator"),
    sessionTimerWidget: document.getElementById("sessionTimerWidget"),
    sessionTimerClock: document.getElementById("sessionTimerClock")
  };

  // Setup click-to-pin and popover management
  setupPopoverEvents();

  // Initialize Local VFS Engine
  initLocalVfs();

  const vfsBadge = document.getElementById("localVfsBadge");
  if (vfsBadge) {
    vfsBadge.addEventListener("click", async () => {
      if (window.__pwshTerminal && typeof window.__pwshTerminal.attachLocalFolder === "function") {
        await window.__pwshTerminal.attachLocalFolder();
      } else {
        await mountLocalDirectory();
      }
    });
  }

  // Keep terminal clicked to focus input (preserve drag-to-select)
  let appVpMouseDownX = 0;
  let appVpMouseDownY = 0;
  elements.viewport.addEventListener("mousedown", (e) => {
    appVpMouseDownX = e.clientX;
    appVpMouseDownY = e.clientY;
  });
  elements.viewport.addEventListener("click", (e) => {
    const moved = Math.hypot(e.clientX - appVpMouseDownX, e.clientY - appVpMouseDownY) > 4;
    const sel = window.getSelection ? window.getSelection().toString() : "";
    if (moved || (sel && sel.length > 0)) return;
    if (!e.target.closest(".action-btn") && 
        !e.target.closest("a") && 
        !e.target.closest(".suggestion-item") &&
        !e.target.closest(".clone-cmd") &&
        !e.target.closest("#presenceWidgetContainer")) {
      elements.input.focus();
      if (window.__pwshTerminal) {
        window.__pwshTerminal.updateCaret();
      }
    }
  });

  // Restore focus whenever returning to window from system dialogs/prompts
  window.addEventListener("focus", () => {
    const sel = window.getSelection ? window.getSelection().toString() : "";
    if (sel && sel.length > 0) return;
    elements.input.focus();
    if (window.__pwshTerminal) {
      window.__pwshTerminal.updateCaret();
    }
  });

  // Global keyboard shortcuts (Ctrl+L to clear)
  window.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.key.toLowerCase() === "l") {
      e.preventDefault();
      if (window.__pwshTerminal) {
        if (window.__pwshTerminal.mode === "INPUT") {
          window.__pwshTerminal.clearScreen();
        }
      }
    }
  });

  // Single boot-level owner for presence subscription and termination listeners
  window.__PR_APP_OWNS_BOOT_PRESENCE = true;
  window.__PR_AUTH_INIT_FAILURE = null;

  // Verify existing terminal session against hydrated Firebase Auth & RTDB account/grant
  const localSess = getCurrentSession();
  if (localSess && localSess.uid) {
    purgeLegacyLocalAuthStorage();
    const authRes = await waitForAuthReady(6000);
    if (authRes.status === "timeout" || authRes.status === "unavailable" || authRes.status === "error") {
      // Distinct initialization failure: do NOT treat slow hydration or unavailability as signed-out
      window.__PR_AUTH_INIT_FAILURE = authRes.error || "Authentication initialization did not complete in time. Refresh to retry or sign in again.";
      stopPresenceSubscription();
    } else if (!authRes.user || authRes.user.uid !== localSess.uid) {
      await signOutTerminalUser();
      stopPresenceSubscription();
    } else {
      const check = await validateUserProfile(authRes.user.uid, localSess.user, localSess.profileId || null);
      if (!check.valid || check.profile.mustChangePassword) {
        await signOutTerminalUser();
        stopPresenceSubscription();
      } else {
        const profileId = check.profile.profileId;
        const reloadCheck = await prepareReloadSessionId(profileId);
        if (reloadCheck.terminated) {
          await signOutTerminalUser();
          stopPresenceSubscription();
        } else {
          sessionStorage.setItem("auth_user", check.profile.username);
          sessionStorage.setItem("auth_role", check.profile.role);
          sessionStorage.setItem("auth_profile_id", profileId);
          await initPresenceEngine(profileId, check.profile.username, authRes.user.uid);
          setupTerminationListener(profileId);
          startPresenceSubscription(profileId, check.profile.role);
        }
      }
    }
  } else {
    // Ensure lingering authGrant is revoked without wiping the reusable anonymous UID
    stopPresenceSubscription();
    if (!window.__PR_TEST_MODE) {
      const authRes = await waitForAuthReady(1000);
      if (authRes.status === "ready" && authRes.user) {
        await signOutTerminalUser();
      }
    }
  }

  try {
    const cachedEntry = loadCachedIndex();
    const files = await getRepositoryIndex();
    const cacheStatus = getCacheStatus();

    if (elements.statusIndicator) {
      elements.statusIndicator.className = cachedEntry ? "status-indicator cached" : "status-indicator online";
    }

    if (elements.statusCount) {
      elements.statusCount.textContent = `${files.length.toLocaleString()} items`;
    }

    if (elements.statusText) {
      elements.statusText.textContent = `Connected: ${REPO_CONFIG.repo} [${cacheStatus.refetchesUsed}/6 refetches]`;
    }

    const terminalInstance = new Terminal(files, elements);
    window.__pwshTerminal = terminalInstance;
  } catch (error) {
    console.warn("[App] Initial tree fetch failed, switching to fallback:", error);

    if (elements.statusIndicator) {
      elements.statusIndicator.className = "status-indicator offline";
    }

    if (elements.statusText) {
      elements.statusText.textContent = "Offline Fallback Mode";
    }

    const fallbackFiles = getOfflineFallback();
    const terminalInstance = new Terminal(fallbackFiles, elements);
    window.__pwshTerminal = terminalInstance;

    terminalInstance.appendRaw(
      `[!] Warning: ${error.message}\n` +
      `Continuing in offline fallback mode with pre-indexed repository files.\n\n`
    );
  }

  setTimeout(() => {
    elements.input.focus();
  }, 100);
}

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", initApp);
} else {
  initApp();
}
