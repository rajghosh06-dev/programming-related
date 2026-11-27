import { 
  REPO_CONFIG, 
  getCacheStatus, 
  refetchRepositoryIndex 
} from './api.js';
import {
  SESSION_TTL_MS,
  VALID_ROLES,
  isValidUsernameFormat,
  isValidProfileIdFormat,
  normalizeUsername,
  usernameToProfileId,
  signInTerminalUser,
  completeFirstTimeOnboarding,
  retryOnboardingFlagUpdate,
  changeSignedInPassword,
  fetchAllUserProfiles,
  findUserProfilesByUsername,
  adminAddUser,
  adminResetUserPassword,
  adminRemoveUser,
  saveSession,
  clearSession,
  signOutTerminalUser,
  getCurrentSession,
  isSessionActive,
  formatRemainingTime,
  syncSessionTimer
} from './auth.js';
import { getFirebaseAuth } from './firebase_config.js';
import {
  updatePresenceUser,
  removeCurrentPresence,
  getCachedPresenceMap,
  setCachedUserProfiles,
  setupTerminationListener,
  teardownTerminationListener,
  terminateSession,
  terminateAllSessionsForUid,
  terminateAllSessionsForUser,
  removeUserPresenceTree,
  fetchVisibleSessions,
  resolveSessionTarget,
  getDeviceId,
  markActive
} from './presence.js';
import {
  mountLocalDirectory,
  unmountLocalDirectory,
  searchContent,
  readLocalFile,
  updateLocalVfsBadge
} from './local_vfs.js';

/**
 * Pinned authoring build version extracted from DistanceVector.pkt in TEST-CISCO
 */
export const COMPATIBLE_PKT_VERSION = "9.0.1.0858";

/**
 * Windows Launcher ZIP Distribution Asset (Google Drive)
 */
export const WINDOWS_LAUNCHER_GDRIVE_ASSET = {
  fileId: "1Phy6XOjjWxgqmG1dXiLjoDcp86U7eNFv",
  filename: "launch-terminal.zip",
  innerDir: "launch-terminal",
  innerBat: "launch-terminal.bat",
  directDownloadUrl: "https://drive.google.com/uc?export=download&id=1Phy6XOjjWxgqmG1dXiLjoDcp86U7eNFv",
  sharingUrl: "https://drive.google.com/file/d/1Phy6XOjjWxgqmG1dXiLjoDcp86U7eNFv/view?usp=sharing"
};

/**
 * Generates an authentic Windows setup device identifier:
 * Format: "DESKTOP-" followed by 7 random uppercase alphanumeric characters (e.g., "DESKTOP-7K4M9J2").
 */
export function generateDesktopId() {
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let code = "";
  for (let i = 0; i < 7; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return `DESKTOP-${code}`;
}

/**
 * Validates and retrieves an authentic Windows device identifier.
 * Purges invalid formats or test tokens (WIN1, WIN2, K1, K2, MOCK)
 * and strictly enforces /^DESKTOP-[A-Z0-9]{7}$/.
 * @returns {string} Validated deviceId
 */
export function getOrCreateDeviceId() {
  const current = localStorage.getItem("pwsh_terminal_device_id");
  const testTokens = ["WIN1", "WIN2", "K1", "K2", "MOCK"];
  const hasTestToken = current && testTokens.some(token => current.includes(token));
  const isValidFormat = current && /^DESKTOP-[A-Z0-9]{7}$/.test(current);

  if (!current || hasTestToken || !isValidFormat) {
    localStorage.removeItem("pwsh_terminal_device_id");
    const deviceId = generateDesktopId();
    localStorage.setItem("pwsh_terminal_device_id", deviceId);
    return deviceId;
  }
  return current;
}

export class Terminal {
  constructor(apiFiles, elements) {
    // Normalize both files (blobs) and directories (trees)
    this.rawItems = Array.isArray(apiFiles) ? apiFiles : [];
    this.items = this.rawItems.map(item => {
      if (typeof item === 'string') {
        return { path: item, type: 'blob', size: 0, mode: '100644' };
      }
      return item;
    });

    // Lookup map
    this.fileMap = new Map();
    this.items.forEach(i => this.fileMap.set(i.path, i));

    // DOM Elements
    this.output = elements.output;
    this.input = elements.input;
    this.suggestions = elements.suggestions;
    this.actions = elements.actions;
    this.viewport = elements.viewport;
    this.window = elements.window || document.getElementById('terminalWindow');
    this.grepWarningBox = elements.grepWarningBox || document.getElementById('grepWarningBox');
    this.grepResultsBox = elements.grepResultsBox || document.getElementById('grepResultsBox');
    this.grepActionBox = elements.grepActionBox || document.getElementById('grepActionBox');
    this.unifiedPanel = elements.unifiedPanel || document.getElementById('unifiedAssistantPanel');
    this.assistantTag = document.getElementById('assistantTag');
    this.assistantSummary = document.getElementById('assistantSummary');
    this.assistantHints = document.getElementById('assistantHints');
    this.promptTextElement = document.getElementById('promptText') || document.querySelector('.prompt-text');
    this.statusText = elements.statusText || document.getElementById('statusText');
    this.statusCount = elements.statusCount || document.getElementById('statusCount');
    this.statusIndicator = elements.statusIndicator || document.getElementById('statusIndicator');
    this.caretElement = document.getElementById('customCaret');
    this.caretMirror = document.getElementById('caretMirror');

    // Terminal State & Authentication
    this.filteredResults = [];
    this.selectedIndex = 0;
    this.activeItem = null;
    this.selectedItem = null;
    this.currentQuery = "";
    this.actionMode = null; // null | "ITEM" | "SERVE_OS" | "CISCO_PKT_COMPATIBLE"
    this.grepActive = false;
    this.grepResults = [];
    this.grepSelectedIndex = 0;
    this.grepPendingQuery = "";
    this.commandHistory = [];
    this.history = this.commandHistory;
    this.historyIndex = -1;

    // Virtual File System (VFS) State
    this.cwd = "";
    this.indexer = { files: this.items };

    // Authentication Subsystem
    this.isMaskedInput = false;
    this.rawPasswordBuffer = "";
    this.authMode = "USERNAME";
    this.pendingAuthUser = null;
    this.pendingUsername = "";
    this.pendingAuthRole = null;
    this.pendingOnboardingUid = null;
    this.pendingOnboardingProfileId = null;
    this.tempInitPassword = null;
    this.tempAuthPassword = null;
    this.passResetState = null;
    this.tempCurrentPassword = null;
    this.tempNewPassword = null;
    this.currentUid = null;
    this.currentProfileId = null;
    this.sessionTimer = null;
    this.isInputDisabled = false;

    this.sessionTimerWidget = elements.sessionTimerWidget || document.getElementById('sessionTimerWidget');
    this.sessionTimerClock = elements.sessionTimerClock || document.getElementById('sessionTimerClock');
    this.sessionCountdownInterval = null;

    const initFailure = (typeof window !== "undefined" && window.__PR_AUTH_INIT_FAILURE)
      ? window.__PR_AUTH_INIT_FAILURE
      : null;
    if (typeof window !== "undefined" && window.__PR_AUTH_INIT_FAILURE) {
      window.__PR_AUTH_INIT_FAILURE = null;
    }

    const activeSession = initFailure ? null : getCurrentSession();
    if (activeSession) {
      this.currentUser = activeSession.user;
      this.currentRole = activeSession.role;
      this.currentUid = activeSession.uid || null;
      this.currentProfileId = activeSession.profileId || (this.currentUser ? usernameToProfileId(this.currentUser) : null);
      this.mode = "INPUT";
      this.authState = null;
      this.initPromptConfig();
      this.initBootBanner();
      this.scheduleSessionExpiration(activeSession.remainingMs);
      this.startSessionCountdown();
      if (typeof window === "undefined" || !window.__PR_APP_OWNS_BOOT_PRESENCE) {
        const subKey = this.currentProfileId || this.currentUid;
        setupTerminationListener(subKey);
        if (typeof window !== "undefined" && window.__startPresenceSubscription) {
          window.__startPresenceSubscription(subKey, this.currentRole);
        }
      }
    } else {
      this.currentUser = null;
      this.currentRole = null;
      this.currentUid = null;
      this.currentProfileId = null;
      this.mode = "AUTH";
      this.authState = "AUTH_USERNAME";
      this.initPromptConfig();
      this.initAuthGate(initFailure);
      this.stopSessionCountdown();
      if (typeof window === "undefined" || !window.__PR_APP_OWNS_BOOT_PRESENCE) {
        teardownTerminationListener();
        if (typeof window !== "undefined" && window.__stopPresenceSubscription) {
          window.__stopPresenceSubscription();
        }
      }
    }

    this.bindEvents();
    this.updateStatus();
    this.updatePromptDisplay();
    this.updateCaret();
  }

  get history() {
    return this.commandHistory;
  }

  set history(val) {
    this.commandHistory = val;
  }

  get passwordBuffer() {
    return this.rawPasswordBuffer;
  }

  set passwordBuffer(val) {
    this.rawPasswordBuffer = val;
  }

  get pendingUsername() {
    return this.pendingAuthUser;
  }

  set pendingUsername(val) {
    this.pendingAuthUser = val;
  }

  renderPrompt(text) {
    if (this.promptTextElement) {
      this.promptTextElement.textContent = text;
    }
  }

  handleCtrlC() {
    if (this._logoutInProgress || this.authState === "AUTH_SIGNING_OUT" || this.isInputDisabled || (this.input && this.input.disabled)) {
      return;
    }

    if (this.mode === "AUTH") {
      const currentInput = this.isMaskedInput ? "*".repeat(this.rawPasswordBuffer.length) : (this.input ? this.input.value : "");
      const prefix = this.getPromptPrefix();
      this.appendRaw(`${prefix}${currentInput}^C\n\n`);

      if (this.pendingOnboardingUid) {
        signOutTerminalUser().catch(() => {});
      }

      this.authMode = "USERNAME";
      this.authState = "AUTH_USERNAME";
      this.pendingUsername = "";
      this.pendingAuthUser = null;
      this.pendingAuthRole = null;
      this.pendingOnboardingUid = null;
      this.pendingOnboardingProfileId = null;
      this.passwordBuffer = "";
      this.rawPasswordBuffer = "";
      this.tempInitPassword = null;
      this.tempAuthPassword = null;
      this.isMaskedInput = false;
      if (this.input) {
        this.input.value = "";
      }
      this.renderPrompt("Enter Username: ");
      this.updateCaret();
      this.scrollBottom();
      if (this.input) {
        this.input.focus();
      }
      return;
    }

    if (this.mode === "PASS_RESET") {
      const currentInput = this.isMaskedInput ? "*".repeat(this.rawPasswordBuffer.length) : (this.input ? this.input.value : "");
      const prefix = this.getPromptPrefix();
      this.appendRaw(`${prefix}${currentInput}^C\n\n`);

      this.passResetState = null;
      this.tempCurrentPassword = null;
      this.tempNewPassword = null;
      this.rawPasswordBuffer = "";
      this.isMaskedInput = false;
      this.mode = "INPUT";
      if (this.input) {
        this.input.value = "";
      }
      this.updatePromptDisplay();
      this.updateCaret();
      this.scrollBottom();
      if (this.input) {
        this.input.focus();
      }
      return;
    }

    // Standard Interactive CLI Mode (INPUT / ACTION / GREP)
    const currentCmd = this.input ? this.input.value : "";
    const prefix = this.getPromptPrefix();

    if (this.actions) {
      this.actions.style.display = "none";
      this.actions.innerHTML = "";
    }
    this.hideSuggestions();
    this.hideGrepWarning();
    this.closeGrepResults();
    this.closeUnifiedAssistant();
    this.mode = "INPUT";
    this.actionMode = null;
    this.activeItem = null;

    this.appendRaw(`${prefix}${currentCmd}^C\n`);
    if (this.input) {
      this.input.value = "";
    }
    this.historyIndex = this.history.length;
    this.updatePromptDisplay();
    this.updateCaret();
    this.scrollBottom();
    if (this.input) {
      this.input.focus();
    }
  }

  printLine(text) {
    this.appendRaw(`${text}\n`);
    this.scrollBottom();
  }

  printSuccess(text) {
    this.appendRaw(`${text}\n`);
    this.scrollBottom();
  }

  printInfo(text) {
    this.appendRaw(`${text}\n`);
    this.scrollBottom();
  }

  printWarning(text) {
    this.appendRaw(`${text}\n`);
    this.scrollBottom();
  }

  printError(text) {
    this.appendRaw(`${text}\n`);
    this.scrollBottom();
  }

  async downloadFile(path, filename) {
    const fname = filename || (path ? path.split("/").pop() : "file");
    this.printLine(`[*] Downloading ${fname}...`);
    const rawUrl = `https://raw.githubusercontent.com/${REPO_CONFIG.owner}/${REPO_CONFIG.repo}/${REPO_CONFIG.branch}/${path}`;
    try {
      const response = await fetch(rawUrl);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const blobUrl = URL.createObjectURL(blob);

      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);

      this.printSuccess(`[OK] Download complete: ${fname}`);
    } catch (err) {
      this.printError(`[ERR] Failed to download file: ${err.message}`);
      // Fallback: window.open as last resort
      window.open(rawUrl, "_blank");
      this.resetPrompt(`Opened download URL in new tab: ${fname}`);
    }
  }

  /**
   * Initializes prompt drive and username/device-id from localStorage
   * Preserves authentic DESKTOP-XXXXXXX uniform prompt naming across all users
   */
  initPromptConfig() {
    this.drive = localStorage.getItem("pwsh_terminal_drive") || "D";

    const customUser = localStorage.getItem("pwsh_terminal_username");
    if (customUser && customUser.trim().length > 0) {
      this.userOrDevice = customUser.trim();
    } else {
      this.userOrDevice = getOrCreateDeviceId();
    }
    this.deviceId = this.userOrDevice;
  }

  get deviceId() {
    return this.userOrDevice;
  }

  set deviceId(v) {
    this.userOrDevice = v;
  }

  formatPromptPath() {
    const base = `${this.drive}:\\${this.userOrDevice}\\Programming-Related`;
    const cleanCwd = (this.cwd || "").replace(/^[\\\/]+|[\\\/]+$/g, "").replace(/\//g, "\\");
    if (!cleanCwd) {
      return base;
    }
    return `${base}\\${cleanCwd}`;
  }

  getPromptPath() {
    return this.formatPromptPath();
  }

  getPromptPrefix() {
    if (this.mode === "AUTH") {
      if (this.authState === "AUTH_USERNAME") return "Enter Username: ";
      if (this.authState === "AUTH_PASSWORD") return "Password: ";
      if (this.authState === "AUTH_INIT_PWD") return "New Personal Password (min 8 characters): ";
      if (this.authState === "AUTH_CONFIRM_PWD") return "Confirm Personal Password: ";
      if (this.authState === "AUTH_ONBOARD_FLAG_RETRY") return "Press Enter to retry profile update (or Ctrl+C to sign out): ";
    }
    if (this.mode === "PASS_RESET") {
      if (this.passResetState === "PASS_RESET_CURRENT") return "Current Password: ";
      if (this.passResetState === "PASS_RESET_NEW") return "New Password (min 8 characters): ";
      if (this.passResetState === "PASS_RESET_CONFIRM") return "Confirm New Password: ";
    }
    return `PS ${this.getPromptPath()}> `;
  }

  updatePromptDisplay() {
    if (this.promptTextElement) {
      this.promptTextElement.textContent = this.getPromptPrefix();
    }
  }

  initAuthGate(alertMessage = null) {
    this.stopSessionCountdown();
    this.cwd = "";
    this.mode = "AUTH";
    this.authMode = "USERNAME";
    this.authState = "AUTH_USERNAME";
    this.isMaskedInput = false;
    this.rawPasswordBuffer = "";
    this.pendingAuthUser = null;
    this.pendingUsername = "";
    this.pendingAuthRole = null;
    this.pendingOnboardingUid = null;
    this.pendingOnboardingProfileId = null;
    this.tempInitPassword = null;
    this.tempAuthPassword = null;
    this.passResetState = null;
    this.tempCurrentPassword = null;
    this.tempNewPassword = null;

    this.output.textContent = "";
    let html = `PowerShell 7.6.9 - Authentication Subsystem\nRepository: Programming-Related\n\n`;

    const flashNotice = sessionStorage.getItem("auth_init_flash");
    if (flashNotice) {
      sessionStorage.removeItem("auth_init_flash");
      html += `<span style="color: #16c60c;">[OK] Account setup complete. Please sign-in to continue.</span>\n\n`;
    } else if (alertMessage) {
      html += `<span style="color: #e5c07b;">[!] ${this.escapeHTML(alertMessage)}</span>\n\n`;
    }

    this.appendHTML(html.replace(/\n/g, "<br>"));
    if (this.promptTextElement) {
      this.promptTextElement.textContent = "Enter Username: ";
    }
    this.input.value = "";
    this.setInputDisabled(false);
    this.hideSuggestions();
    this.hideGrepWarning();
    this.closeGrepResults();
    this.closeUnifiedAssistant();
    this.mode = "AUTH";
    this.authMode = "USERNAME";
    this.authState = "AUTH_USERNAME";
    if (this.actions) {
      this.actions.style.display = "none";
      this.actions.innerHTML = "";
    }
    this.updateCaret();
    this.scrollBottom();
  }

  renderAuthGate(alertMessage = null) {
    return this.initAuthGate(alertMessage);
  }

  setInputDisabled(disabled) {
    this.isInputDisabled = !!disabled;
    if (this.input) {
      this.input.disabled = !!disabled;
      if (disabled) {
        this.input.blur();
      } else {
        this.input.focus();
      }
    }
    if (this.caretElement) {
      this.caretElement.style.display = disabled ? "none" : "";
    }
    this.updateCaret();
  }

  scheduleSessionExpiration(ms) {
    if (this.sessionTimer) {
      clearTimeout(this.sessionTimer);
    }
    this.sessionTimer = setTimeout(() => {
      this.logout("Session expired after 3 hours. Please sign in again.");
    }, ms);
  }

  /**
   * Starts live 1-second countdown clock in status bar
   */
  startSessionCountdown(skipRemoteSync = false) {
    this.stopSessionCountdown();

    const widget = this.sessionTimerWidget || document.getElementById("sessionTimerWidget");
    const clock = this.sessionTimerClock || document.getElementById("sessionTimerClock");

    if (widget) {
      widget.classList.add("authenticated");
      widget.style.display = "inline-flex";
    }

    const updateClock = () => {
      const loginTimeStr = sessionStorage.getItem("auth_login_time");
      const loginTime = loginTimeStr ? parseInt(loginTimeStr, 10) : Date.now();
      const elapsed = Date.now() - loginTime;
      const remainingMs = Math.max(0, SESSION_TTL_MS - elapsed);

      if (clock) {
        clock.textContent = formatRemainingTime(remainingMs);
      }

      if (widget) {
        widget.classList.remove("timer-warning", "timer-critical");
        if (remainingMs <= 5 * 60 * 1000) {
          widget.classList.add("timer-critical");
        } else if (remainingMs <= 15 * 60 * 1000) {
          widget.classList.add("timer-warning");
        }
      }

      if (remainingMs <= 0) {
        this.stopSessionCountdown();
        this.logout("Session expired after 3 hours. Please sign in again.");
      }
    };

    updateClock();
    this.sessionCountdownInterval = setInterval(updateClock, 1000);

    // Synchronize start time across active sessions under /authGrants/{anonUid}
    const profileKey = this.currentProfileId || this.currentUid;
    if (!skipRemoteSync && profileKey) {
      syncSessionTimer(profileKey, this.currentUid).then(() => {
        updateClock();
      }).catch(() => {});
    }
  }

  /**
   * Stops live session countdown clock and hides widget
   */
  stopSessionCountdown() {
    if (this.sessionCountdownInterval) {
      clearInterval(this.sessionCountdownInterval);
      this.sessionCountdownInterval = null;
    }
    const widget = this.sessionTimerWidget || document.getElementById("sessionTimerWidget");
    const clock = this.sessionTimerClock || document.getElementById("sessionTimerClock");
    if (widget) {
      widget.classList.remove("authenticated", "timer-warning", "timer-critical");
      widget.style.display = "none";
    }
    if (clock) {
      clock.textContent = "03:00:00";
    }
  }

  /**
   * Synchronously locks out command input, timers, and transient terminal modes
   * immediately when a session expires or authorization is revoked.
   */
  beginAuthLockout() {
    if (this.sessionTimer) {
      clearTimeout(this.sessionTimer);
      this.sessionTimer = null;
    }
    this.stopSessionCountdown();
    this.setInputDisabled(true);
    this.mode = "AUTH";
    this.authMode = "LOCKED";
    this.authState = "AUTH_SIGNING_OUT";
    this.hideSuggestions();
    this.hideGrepWarning();
    this.closeGrepResults();
    this.closeUnifiedAssistant();
    if (this.actions) {
      this.actions.style.display = "none";
      this.actions.innerHTML = "";
    }
    this.isMaskedInput = false;
    this.rawPasswordBuffer = "";
    this.tempInitPassword = null;
    this.tempAuthPassword = null;
    this.pendingAuthUser = null;
    this.pendingAuthRole = null;
    this.pendingOnboardingUid = null;
    this.pendingOnboardingProfileId = null;
    this.actionMode = null;
    this.activeItem = null;
    this.cwd = "";
    this.passResetState = null;
    this.tempCurrentPassword = null;
    this.tempNewPassword = null;
    if (this.input) {
      this.input.value = "";
    }
  }

  async logout(reason = "You have signed out.") {
    if (this._logoutInProgress) {
      return this._logoutInProgress;
    }
    const uid = this.currentUid || sessionStorage.getItem("auth_uid");
    const profileId = this.currentProfileId || sessionStorage.getItem("auth_profile_id") || (this.currentUser ? usernameToProfileId(this.currentUser) : uid);
    this.currentUser = null;
    this.currentRole = null;
    this.currentUid = null;
    this.currentProfileId = null;
    this.beginAuthLockout();
    clearSession();

    this._logoutInProgress = (async () => {
      teardownTerminationListener();
      try {
        await removeCurrentPresence(profileId);
      } catch (e) {}

      if (typeof window.__stopPresenceSubscription === "function") {
        window.__stopPresenceSubscription();
      }

      await signOutTerminalUser();
      this.initAuthGate(reason);
    })();
    try {
      await this._logoutInProgress;
    } finally {
      this._logoutInProgress = null;
    }
  }

  initBootBanner() {
    this.output.textContent = "PowerShell 7.6.9\n\n";
  }

  /**
   * Complete resolution of /clear & /cls viewport scroll bug:
   * Sets textContent, resets scrollTop to 0 immediately with scrollTo top:0 instant.
   */
  clearScreen() {
    this.output.textContent = "PowerShell 7.6.9\n\n";
    this.viewport.scrollTop = 0;
    if (typeof this.viewport.scrollTo === 'function') {
      this.viewport.scrollTo({ top: 0, behavior: 'instant' });
    }
    this.input.value = "";
    this.hideSuggestions();
    this.hideGrepWarning();
    this.closeGrepResults();
    this.closeUnifiedAssistant();
    this.actions.style.display = "none";
    this.actions.innerHTML = "";
    this.mode = "INPUT";
    this.actionMode = null;
    this.activeItem = null;
    this.updatePromptDisplay();
    this.input.focus();
    this.updateCaret();
  }

  updateStatus(customMessage = null) {
    if (this.statusCount) {
      this.statusCount.textContent = `${this.items.length.toLocaleString()} items`;
    }
    if (this.statusText) {
      if (customMessage) {
        this.statusText.textContent = customMessage;
      } else {
        const cache = getCacheStatus();
        this.statusText.textContent = `Connected: ${REPO_CONFIG.repo} [${cache.refetchesUsed}/6 refetches]`;
      }
    }
  }

  appendRaw(text) {
    const textNode = document.createTextNode(text);
    this.output.appendChild(textNode);
    this.scrollBottom();
  }

  appendHTML(html) {
    const wrapper = document.createElement("div");
    wrapper.innerHTML = html;
    while (wrapper.firstChild) {
      this.output.appendChild(wrapper.firstChild);
    }
    this.scrollBottom();
  }

  scrollBottom() {
    requestAnimationFrame(() => {
      this.viewport.scrollTop = this.viewport.scrollHeight;
    });
  }

  bindEvents() {
    this.input.addEventListener("input", (e) => {
      markActive();
      this.handleInput(e);
      this.updateCaret();
    });
    this.input.addEventListener("paste", (e) => {
      markActive();
      if (this.handleMaskedPaste(e)) {
        this.updateCaret();
      }
    });
    this.input.addEventListener("keydown", (e) => {
      markActive();
      this.handleKeydown(e);
      this.updateCaret();
    });
    this.input.addEventListener("keyup", () => this.updateCaret());
    this.input.addEventListener("click", () => this.updateCaret());
    this.input.addEventListener("select", () => this.updateCaret());
    this.input.addEventListener("focus", () => this.updateCaret());
    this.input.addEventListener("blur", () => this.updateCaret());

    // Viewport click to refocus input (preserve drag-to-select)
    let vpMouseDownX = 0;
    let vpMouseDownY = 0;
    this.viewport.addEventListener("mousedown", (e) => {
      vpMouseDownX = e.clientX;
      vpMouseDownY = e.clientY;
    });
    this.viewport.addEventListener("click", (e) => {
      if (this.isInputDisabled || (this.input && this.input.disabled)) return;
      const moved = Math.hypot(e.clientX - vpMouseDownX, e.clientY - vpMouseDownY) > 4;
      const sel = window.getSelection ? window.getSelection().toString() : "";
      if (moved || (sel && sel.length > 0)) return;
      if (!e.target.closest(".action-btn") && 
          !e.target.closest("a") && 
          !e.target.closest(".suggestion-item") &&
          !e.target.closest(".clone-cmd")) {
        this.input.focus();
        this.updateCaret();
      }
    });

    // Window focus/blur restoration
    window.addEventListener("focus", () => {
      if (this.isInputDisabled || (this.input && this.input.disabled)) return;
      const sel = window.getSelection ? window.getSelection().toString() : "";
      if (sel && sel.length > 0) return;
      this.input.focus();
      this.updateCaret();
    });
    window.addEventListener("blur", () => {
      this.updateCaret();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        if (this.isInputDisabled || (this.input && this.input.disabled)) return;
        const sel = window.getSelection ? window.getSelection().toString() : "";
        if (sel && sel.length > 0) return;
        this.input.focus();
        this.updateCaret();
      }
    });
  }

  /**
   * Tracks and renders the authentic Windows Terminal block cursor.
   * Blinks when focused; renders an authentic persistent outline block when unfocused.
   */
  updateCaret() {
    if (!this.caretElement || !this.input) return;

    const val = this.input.value || "";
    const pos = typeof this.input.selectionStart === "number" ? this.input.selectionStart : val.length;

    if (this.caretMirror) {
      // Calculate text width up to cursor position
      this.caretMirror.textContent = val.substring(0, pos);
      const textWidth = this.caretMirror.getBoundingClientRect().width;
      const scrollLeft = this.input.scrollLeft || 0;
      const leftPos = Math.max(0, textWidth - scrollLeft);
      this.caretElement.style.left = `${leftPos}px`;

      // Match character cell width
      this.caretMirror.textContent = "W";
      const charWidth = this.caretMirror.getBoundingClientRect().width || 9;
      this.caretElement.style.width = `${charWidth}px`;
    }

    // Active focus state: if focused, blink; if blurred (dialog open), show persistent outline
    const isFocused = document.activeElement === this.input;
    if (isFocused) {
      this.caretElement.classList.remove("unfocused");
      // Reset animation to solid phase immediately on user action
      this.caretElement.style.animation = "none";
      this.caretElement.offsetHeight; // trigger reflow
      this.caretElement.style.animation = "";
    } else {
      this.caretElement.classList.add("unfocused");
    }
  }

  toggleMaximize() {
    const isMax = this.window.classList.toggle("maximized");
    document.body.classList.toggle("has-maximized", isMax);
    const btn = document.getElementById("btnMaximize");
    if (btn) {
      btn.textContent = isMax ? "[R]" : "[M]";
      btn.title = isMax ? "Restore Down" : "Maximize";
    }
    this.scrollBottom();
  }

  /**
   * Handle user typing in the CLI input box.
   * Dispatches '$' to Grep Guard, '/' to Slash Commands, and '@' to File/Dir Search.
   */
  handleInput(e) {
    if (this.isMaskedInput && (this.mode === "AUTH" || this.mode === "PASS_RESET")) {
      // Defense-in-depth: never let plaintext remain in visible DOM <input>
      const expectedMask = "*".repeat((this.rawPasswordBuffer || "").length);
      const curVal = this.input ? String(this.input.value || "") : "";
      if (curVal !== expectedMask) {
        if (e && typeof e.data === "string" && e.inputType && e.inputType.startsWith("insert")) {
          const cleanData = e.data.replace(/[\r\n]+/g, "");
          if (cleanData) {
            this.rawPasswordBuffer = (this.rawPasswordBuffer || "") + cleanData;
          }
        }
        this.syncMaskedInputDisplay((this.rawPasswordBuffer || "").length);
      }
      return;
    }
    if (this.mode !== "INPUT") return;
    const value = e.target.value;
    const trimmed = value.trim();

    // 1. In-File Grep Guard on '$'
    if (trimmed.startsWith("$")) {
      this.hideSuggestions();
      const q = trimmed.slice(1).trim();
      this.grepPendingQuery = q;
      if (!window.__localVfsHandle) {
        this.showGrepWarning(q);
      } else {
        this.hideGrepWarning();
      }
      return;
    } else {
      this.hideGrepWarning();
    }

    // 2. Built-in Slash Commands (Single '/' prefix fix)
    if (trimmed.startsWith("/")) {
      const query = trimmed.slice(1).toLowerCase();
      const commands = [
        { name: "clear", desc: "Clear terminal buffer", usage: "/clear" },
        { name: "cls", desc: "Clear terminal buffer", usage: "/cls" },
        { name: "re-fetch", desc: "Force cache refresh (max 6/session)", usage: "/re-fetch" },
        { name: "cache", desc: "Inspect cache status & quota", usage: "/cache" },
        { name: "serve", desc: "Interactive multi-OS standalone launcher", usage: "/serve" },
        { name: "install-cisco-pkt-compatible", desc: "Interactive source selector for lab build 9.0.1.0858", usage: "/install-cisco-pkt-compatible" },
        { name: "install-cisco-pkt", desc: "Verified installer workflow for latest Cisco Packet Tracer", usage: "/install-cisco-pkt" },
        { name: "install-winget", desc: "Install, repair or update Windows Package Manager", usage: "/install-winget" },
        { name: "install-wt", desc: "Install or update modern Windows Terminal (wt.exe)", usage: "/install-wt" },
        { name: "install-pwsh", desc: "3-tier hardened installer for PowerShell 7", usage: "/install-pwsh" },
        { name: "set-user", desc: "Change prompt username", usage: "/set-user " },
        { name: "set-drive", desc: "Change prompt drive letter", usage: "/set-drive " },
        { name: "reset-prompt", desc: "Reset prompt to default DESKTOP-XXXXXXX", usage: "/reset-prompt" },
        { name: "reset-password", desc: "Change your signed-in account password", usage: "/reset-password" },
        { name: "pass-reset", desc: "Alias for /reset-password", usage: "/pass-reset" },
        { name: "users", desc: "List authorized account profiles & status (Admin)", usage: "/users" },
        { name: "reset-user-pwd", desc: "Generate one-time temp password for user (Admin)", usage: "/reset-user-pwd " },
        { name: "add-user", desc: "Create account & one-time temp password (Admin)", usage: "/add-user " },
        { name: "remove-user", desc: "Permanently remove user account & presence (Admin)", usage: "/remove-user " },
        { name: "sessions", desc: "Inspect active sessions (Admin: all, User: own)", usage: "/sessions" },
        { name: "terminate", desc: "Terminate a session (Admin: any, User: own)", usage: "/terminate " },
        { name: "terminate-user", desc: "Terminate all sessions for a user (Admin)", usage: "/terminate-user " },
        { name: "mount", desc: "Mount local Programming-Related folder via File System Access API", usage: "/mount" },
        { name: "mount-vfs", desc: "Alias for /mount", usage: "/mount-vfs" },
        { name: "unmount", desc: "Detach local folder & clear VFS index", usage: "/unmount" },
        { name: "unmount-vfs", desc: "Alias for /unmount", usage: "/unmount-vfs" },
        { name: "logout", desc: "Sign out of terminal session", usage: "/logout" },
        { name: "help", desc: "Show command reference", usage: "/help" }
      ];

      this.filteredResults = commands
        .filter(c => c.name.startsWith(query))
        .map(c => ({ type: "cmd", name: c.name, desc: c.desc, usage: c.usage }));

      this.selectedIndex = 0;
      this.renderSuggestions();
      return;
    }

    // 3. File & Folder Indexing on '@'
    if (trimmed.startsWith("@")) {
      const query = trimmed.slice(1).toLowerCase();
      this.currentQuery = query;
      this.filteredResults = this.items.filter(item => item.path.toLowerCase().includes(query));
      this.selectedIndex = 0;
      this.renderSuggestions();
      return;
    }

    this.hideSuggestions();
  }

  /**
   * Inline PowerShell warning block when '$' is typed for in-file content search
   */
  showGrepWarning(query = "") {
    this.grepActive = true;
    this.grepPendingQuery = query;
    if (!this.grepWarningBox) {
      this.grepWarningBox = document.getElementById("grepWarningBox");
    }
    if (!this.grepWarningBox) return;

    this.openUnifiedAssistant(
      "GREP_WARNING",
      "LOCAL CONTENT SEARCH",
      "Local VFS Disconnected",
      '<span class="key-hint">[ENTER]</span> Download Clone Script &bull; <span class="key-hint">[0]</span> Mount Local Folder &bull; <span class="key-hint">[ESC]</span> Dismiss'
    );

    if (this.suggestions) this.suggestions.style.display = "none";
    if (this.grepResultsBox) this.grepResultsBox.style.display = "none";
    if (this.grepActionBox) this.grepActionBox.style.display = "none";

    this.grepWarningBox.innerHTML = `
      <div style="font-weight: 600; color: #58a6ff; margin-bottom: 4px;">In-File Search requires local repository access.</div>
      <div style="font-size: 12px; color: #8b949e; line-height: 1.5;">
        Mount your local <span class="clone-cmd">Programming-Related</span> clone or download the quick-clone script.
      </div>
      <div class="grep-actions" style="margin-top: 10px; display: flex; flex-direction: column; gap: 6px;">
        <div class="grep-opt" data-key="enter" style="cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <span class="key-badge" style="background:#21262d; border:1px solid #30363d; padding:2px 6px; border-radius:3px; color:#58a6ff; font-weight:bold;">ENTER</span>
          <span>Download clone script (<span class="clone-cmd">clone-index.bat</span>)</span>
        </div>
        <div class="grep-opt" data-key="0" style="cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <span class="key-badge" style="background:#21262d; border:1px solid #30363d; padding:2px 6px; border-radius:3px; color:#4ec9b0; font-weight:bold;">0</span>
          <span>Mount local cloned repository folder (/mount)</span>
        </div>
        <div class="grep-opt" data-key="esc" style="cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <span class="key-badge" style="background:#21262d; border:1px solid #30363d; padding:2px 6px; border-radius:3px; color:#8b949e; font-weight:bold;">ESC</span>
          <span>Dismiss prompt</span>
        </div>
      </div>
    `;

    const opts = this.grepWarningBox.querySelectorAll(".grep-opt");
    opts.forEach(el => {
      el.addEventListener("click", () => {
        const k = el.dataset.key;
        if (k === "enter") this.executeDirectClone();
        else if (k === "0") this.attachLocalFolder();
        else if (k === "esc") {
          this.hideGrepWarning();
          if (this.input) {
            this.input.value = "";
            this.input.focus();
          }
        }
      });
    });

    this.grepWarningBox.style.display = "block";
    this.scrollBottom();
  }

  hideGrepWarning() {
    this.grepActive = false;
    if (this.grepWarningBox) {
      this.grepWarningBox.style.display = "none";
      this.grepWarningBox.innerHTML = "";
    }
    if ((!this.suggestions || this.suggestions.style.display !== "block") && (!this.grepResults || this.grepResults.length === 0)) {
      this.closeUnifiedAssistant();
    }
  }

  /**
   * Attach local folder via File System Access API
   */
  async attachLocalFolder(customHandle = null) {
    try {
      const result = await mountLocalDirectory(customHandle);
      this.hideGrepWarning();
      this.appendRaw(`[OK] Local VFS mounted: ${result.repository}\n`);
      if (result.persisted) {
        this.appendRaw("[INFO] Persistence: Handle stored in browser database.\n\n");
      } else {
        this.appendRaw("[INFO] Persistence: Active for current session only.\n\n");
      }
      if (this.grepPendingQuery) {
        const q = this.grepPendingQuery;
        this.grepPendingQuery = "";
        await this.runGrepSearch(q);
      } else {
        this.updatePromptDisplay();
        this.updateCaret();
        this.scrollBottom();
        if (this.input) {
          this.input.value = "";
          this.input.focus();
        }
      }
    } catch (err) {
      if (err.name !== "AbortError") {
        this.appendRaw(`[!] Local VFS mount error: ${err.message}\n\n`);
      }
      this.scrollBottom();
      if (this.input) this.input.focus();
    }
  }

  /**
   * Execute 100% offline deep grep search across mounted local directory handle
   */
  async runGrepSearch(query) {
    if (!query || !query.trim()) {
      this.appendRaw("Usage: $ <search_pattern> (e.g. $ dijkstra)\n\n");
      this.scrollBottom();
      return;
    }

    const trimmed = query.trim();
    this.closeGrepResults();
    this.appendRaw(`${this.getPromptPrefix()}$ ${trimmed}\n[*] Searching local repository for '${trimmed}'...\n`);
    this.scrollBottom();

    try {
      const results = await searchContent(trimmed);
      if (!results || results.length === 0) {
        this.appendRaw(`No matches found for '${trimmed}'.\n\n`);
        this.updatePromptDisplay();
        this.updateCaret();
        this.scrollBottom();
        if (this.input) {
          this.input.value = "";
          this.input.focus();
        }
        return;
      }

      const fileCount = new Set(results.map(r => r.path)).size;
      const hitCount = results.length;
      this.appendRaw(`Matches found in ${fileCount} files (${hitCount} hits): [Use ↑/↓, Enter to select, ESC to exit]\n\n`);
      this.scrollBottom();

      this.grepResults = results;
      this.grepSelectedIndex = 0;
      this.mode = "GREP_NAV";
      this.renderGrepResults();
    } catch (err) {
      this.appendRaw(`[ERR] Grep failed: ${err.message}\n\n`);
      this.updatePromptDisplay();
      this.updateCaret();
      this.scrollBottom();
      if (this.input) this.input.focus();
    }
  }

  /**
   * Renders Tier 1 interactive scrollable search results list (.grep-results-viewport)
   */
  renderGrepResults() {
    if (!this.grepResultsBox) {
      this.grepResultsBox = document.getElementById("grepResultsBox");
    }
    if (!this.grepResultsBox) return;

    if (!this.grepResults || this.grepResults.length === 0) {
      this.grepResultsBox.style.display = "none";
      this.grepResultsBox.innerHTML = "";
      return;
    }

    let html = "";
    for (let i = 0; i < this.grepResults.length; i++) {
      const item = this.grepResults[i];
      const isSelected = i === this.grepSelectedIndex;
      const pointer = isSelected ? ">" : "&nbsp;";
      const winPath = this.escapeHTML(item.path.replace(/\//g, "\\"));
      const lineNum = item.lineNum;
      const lineText = this.escapeHTML(item.lineText || "");

      html += `
        <div class="grep-result-item ${isSelected ? "selected" : ""}" data-index="${i}">
          <span class="grep-pointer">${pointer}</span>
          <span class="grep-path-line">${winPath}:${lineNum}</span>
          <span class="grep-text">${lineText}</span>
        </div>
      `;
    }

    this.openUnifiedAssistant(
      "GREP_RESULTS",
      "LOCAL CONTENT SEARCH",
      `${this.grepResults.length} match(es) in local repository`,
      '<span class="key-hint">↑ / ↓</span> Navigate &bull; <span class="key-hint">[ENTER]</span> Match Actions &bull; <span class="key-hint">[ESC]</span> Dismiss'
    );
    if (this.suggestions) this.suggestions.style.display = "none";
    if (this.grepWarningBox) this.grepWarningBox.style.display = "none";
    if (this.grepActionBox) this.grepActionBox.style.display = "none";

    this.grepResultsBox.innerHTML = html;
    this.grepResultsBox.style.display = "block";

    const items = this.grepResultsBox.querySelectorAll(".grep-result-item");
    items.forEach(el => {
      el.addEventListener("click", () => {
        const idx = parseInt(el.dataset.index, 10);
        this.grepSelectedIndex = idx;
        this.openGrepActionBox();
      });
    });

    const selectedEl = this.grepResultsBox.querySelector(".grep-result-item.selected");
    if (selectedEl) {
      selectedEl.scrollIntoView({ block: "nearest" });
    }

    this.scrollBottom();
  }

  /**
   * Opens Tier 2 Context Action Box
   */
  openGrepActionBox() {
    if (!this.grepActionBox) {
      this.grepActionBox = document.getElementById("grepActionBox");
    }
    if (!this.grepActionBox) return;

    const item = this.grepResults[this.grepSelectedIndex];
    if (!item) return;

    this.mode = "GREP_ACTION";

    const winPath = this.escapeHTML(item.path.replace(/\//g, "\\"));
    const baseName = this.escapeHTML(item.path.split("/").pop());

    this.openUnifiedAssistant(
      "GREP_ACTION",
      "MATCH ACTIONS",
      `Line ${item.lineNum} in ${baseName}`,
      '<span class="key-hint">[1]</span> View File &bull; <span class="key-hint">[2]</span> Jump &amp; Browse &bull; <span class="key-hint">[3]</span> Copy Content &bull; <span class="key-hint">[ESC]</span> Back to Search'
    );

    if (this.grepResultsBox) this.grepResultsBox.style.display = "none";

    this.grepActionBox.innerHTML = `
      <div class="action-title" style="font-weight:600; color:#58a6ff; margin-bottom:6px;">Selected File: [FILE] ${winPath} (Line ${item.lineNum})</div>
      <div class="action-options" style="display:flex; flex-wrap:wrap; gap:14px; color:#c9d1d9;">
        <span>Choose action:</span>
        <span class="action-opt" data-action="1" style="cursor: pointer;">[<span class="action-key" style="color:#58a6ff; font-weight:bold;">1</span>] View File (cat)</span>
        <span class="action-opt" data-action="2" style="cursor: pointer;">[<span class="action-key" style="color:#58a6ff; font-weight:bold;">2</span>] Jump &amp; Browse (cd + ls)</span>
        <span class="action-opt" data-action="3" style="cursor: pointer;">[<span class="action-key" style="color:#58a6ff; font-weight:bold;">3</span>] Copy Content</span>
        <span class="action-opt" data-action="esc" style="cursor: pointer;">[<span class="action-key" style="color:#8b949e; font-weight:bold;">ESC</span>] Back to Search</span>
      </div>
    `;
    this.grepActionBox.style.display = "block";

    const opts = this.grepActionBox.querySelectorAll(".action-opt");
    opts.forEach(el => {
      el.addEventListener("click", () => {
        const act = el.dataset.action;
        if (act === "1") this.executeGrepAction(1);
        else if (act === "2") this.executeGrepAction(2);
        else if (act === "3") this.executeGrepAction(3);
        else if (act === "esc") this.closeGrepActionBox();
      });
    });

    this.scrollBottom();
  }

  /**
   * Closes Tier 2 Context Action Box and returns to Tier 1 Results List
   */
  closeGrepActionBox() {
    if (this.grepActionBox) {
      this.grepActionBox.style.display = "none";
      this.grepActionBox.innerHTML = "";
    }
    this.mode = "GREP_NAV";
    this.renderGrepResults();
    if (this.input) this.input.focus();
  }

  /**
   * Fully closes grep results and resets terminal mode to INPUT when not locked in AUTH
   */
  closeGrepResults() {
    if (this.grepResultsBox) {
      this.grepResultsBox.style.display = "none";
      this.grepResultsBox.innerHTML = "";
    }
    if (this.grepActionBox) {
      this.grepActionBox.style.display = "none";
      this.grepActionBox.innerHTML = "";
    }
    this.grepResults = [];
    this.grepSelectedIndex = 0;
    this.closeUnifiedAssistant();

    const isLockedAuth =
      this.mode === "AUTH" ||
      this._logoutInProgress ||
      this.authState === "AUTH_SIGNING_OUT" ||
      this.isInputDisabled;

    if (isLockedAuth) {
      if (this.input) {
        this.input.value = "";
      }
      return;
    }

    this.mode = "INPUT";
    this.updatePromptDisplay();
    this.updateCaret();
    if (this.input) {
      this.input.value = "";
      this.input.focus();
    }
  }

  /**
   * Dispatches Tier 2 contextual action
   * [1] View File (cat)
   * [2] Jump & Browse (cd + ls)
   * [3] Copy Path
   */
  async executeGrepAction(act) {
    const item = this.grepResults[this.grepSelectedIndex];
    if (!item) return;

    if (act === 1) {
      this.closeGrepResults();
      try {
        const text = await readLocalFile(item.path);
        const lines = text.split(/\r?\n/);
        const winPath = item.path.replace(/\//g, "\\");
        const prefix = this.getPromptPrefix();
        this.appendRaw(`${prefix}Get-Content .\\${winPath}\n\n`);

        let html = `<div class="cat-output" style="margin: 6px 0 12px 0; font-family: var(--font-mono, monospace); font-size: 13px; line-height: 1.45; white-space: pre-wrap; word-break: break-all;">`;
        for (let i = 0; i < lines.length; i++) {
          const lineNum = i + 1;
          const lineNumPad = String(lineNum).padStart(4, " ");
          const escaped = this.escapeHTML(lines[i]);
          if (lineNum === item.lineNum) {
            html += `<div style="background: rgba(83, 145, 254, 0.25); color: #5391fe; border-left: 3px solid #5391fe; padding: 1px 6px; font-weight: bold;">${lineNumPad} | ${escaped}</div>`;
          } else {
            html += `<div style="color: #cccccc; padding: 1px 6px;">${lineNumPad} | ${escaped}</div>`;
          }
        }
        html += `</div>\n`;
        this.appendHTML(html);
      } catch (err) {
        this.appendRaw(`[ERR] Failed to read local file '${item.path}': ${err.message}\n\n`);
      }
      this.updatePromptDisplay();
      this.updateCaret();
      this.scrollBottom();
      if (this.input) this.input.focus();
      return;
    }

    if (act === 2) {
      this.closeGrepResults();
      const normalized = item.path.replace(/\\/g, "/");
      const parentFolder = normalized.includes("/") ? normalized.substring(0, normalized.lastIndexOf("/")) : "";
      this.cwd = parentFolder;
      this.updatePromptDisplay();
      this.runLs(this.cwd);
      this.updateCaret();
      this.scrollBottom();
      if (this.input) this.input.focus();
      return;
    }

    if (act === 3 || act === "3") {
      try {
        let content = "";
        if (window.localVfs && typeof window.localVfs.readLocalFile === "function") {
          content = await window.localVfs.readLocalFile(item.path);
        } else if (item.fileHandle && typeof item.fileHandle.getFile === "function") {
          const file = await item.fileHandle.getFile();
          content = await file.text();
        } else {
          content = await readLocalFile(item.path);
        }

        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(content);
        }
        this.printSuccess(`[OK] Copied file content to clipboard: ${item.filename}`);
      } catch (err) {
        this.printError(`[ERR] Failed to copy content to clipboard: ${err.message}`);
      }
      this.resetPrompt();
      return;
    }
  }

  /**
   * Automatically generates, triggers, and executes clone-index.bat on [ENTER]
   */
  executeDirectClone() {
    const bat = `@echo off
title Cloning for Local Text Indexing
cd /d "%~dp0"
echo [*] Creating local directory tmp\\txt-idx...
if not exist "tmp\\txt-idx" mkdir "tmp\\txt-idx"
echo [*] Cloning repository into tmp\\txt-idx...
git clone --depth 1 https://github.com/${REPO_CONFIG.owner}/${REPO_CONFIG.repo}.git "tmp\\txt-idx"
if %ERRORLEVEL% equ 0 (
    echo [OK] Clone complete. Local files ready in tmp\\txt-idx.
) else (
    echo [!] Clone failed. Ensure Git is installed and available in PATH.
)
pause
`;
    this.triggerScriptDownload("clone-index.bat", bat, "application/x-bat;charset=utf-8");

    this.appendRaw(
      `${this.getPromptPrefix()}${this.input.value}\n` +
      "[*] Initiating clone to .\\tmp\\txt-idx...\n" +
      "[*] Download requested for 'clone-index.bat'. Verify the file in your browser Downloads folder before running.\n\n"
    );
    this.hideGrepWarning();
    this.input.value = "";
    this.updateCaret();
    this.scrollBottom();
  }

  formatSize(bytes) {
    if (!bytes || bytes === 0) return "0 KB";
    if (bytes > 1048576) {
      return (bytes / 1048576).toFixed(1) + " MB";
    }
    return (bytes / 1024).toFixed(1) + " KB";
  }

  /**
   * Manages the unified terminal assistant panel for @ (paths), / (commands), and $ (grep)
   */
  openUnifiedAssistant(mode, tag, summary, hintsHtml) {
    if (!this.unifiedPanel) {
      this.unifiedPanel = document.getElementById("unifiedAssistantPanel");
    }
    if (this.unifiedPanel) {
      this.unifiedPanel.style.display = "block";
    }
    if (!this.assistantTag) {
      this.assistantTag = document.getElementById("assistantTag");
    }
    if (this.assistantTag) {
      this.assistantTag.textContent = tag;
    }
    if (!this.assistantSummary) {
      this.assistantSummary = document.getElementById("assistantSummary");
    }
    if (this.assistantSummary) {
      this.assistantSummary.textContent = summary;
    }
    if (!this.assistantHints) {
      this.assistantHints = document.getElementById("assistantHints");
    }
    if (this.assistantHints) {
      this.assistantHints.innerHTML = hintsHtml;
    }
  }

  closeUnifiedAssistant() {
    if (!this.unifiedPanel) {
      this.unifiedPanel = document.getElementById("unifiedAssistantPanel");
    }
    if (this.unifiedPanel) {
      this.unifiedPanel.style.display = "none";
    }
  }

  /**
   * Renders compact 4-line scrollable suggestions frame without any Unicode emojis
   */
  renderSuggestions() {
    if (this.filteredResults.length === 0) {
      this.hideSuggestions();
      return;
    }

    const isCommandMode = this.filteredResults[0] && this.filteredResults[0].type === "cmd";
    if (isCommandMode) {
      this.openUnifiedAssistant(
        "SUGGESTIONS",
        "COMMANDS",
        `${this.filteredResults.length} command(s)`,
        '<span class="key-hint">↑ / ↓</span> Navigate &bull; <span class="key-hint">[ENTER]</span> Select / Execute &bull; <span class="key-hint">[TAB]</span> Complete &bull; <span class="key-hint">[ESC]</span> Dismiss'
      );
    } else {
      this.openUnifiedAssistant(
        "SUGGESTIONS",
        "PATH SEARCH",
        `${this.filteredResults.length} item(s)`,
        '<span class="key-hint">↑ / ↓</span> Navigate &bull; <span class="key-hint">[ENTER]</span> Select &bull; <span class="key-hint">[TAB]</span> Complete &bull; <span class="key-hint">[ESC]</span> Dismiss'
      );
    }

    if (this.grepWarningBox) this.grepWarningBox.style.display = "none";
    if (this.grepResultsBox) this.grepResultsBox.style.display = "none";
    if (this.grepActionBox) this.grepActionBox.style.display = "none";

    this.suggestions.innerHTML = "";

    this.filteredResults.forEach((item, idx) => {
      const div = document.createElement("div");
      div.className = "suggestion-item" + (idx === this.selectedIndex ? " active" : "");

      if (item.type === "cmd") {
        div.innerHTML = `
          <span class="cmd-text"><strong style="color: #4ec9b0;"><span class="slash-prefix">/</span><span class="cmd-name">${this.escapeHTML(item.name)}</span></strong></span>
          <span class="cmd-desc" style="color: #8b949e; font-size: 12px;">${this.escapeHTML(item.desc)}</span>
        `;
        div.onclick = () => {
          this.input.value = item.usage ? item.usage : `/${item.name} `;
          this.hideSuggestions();
          this.input.focus();
        };
      } else if (item.type === "dir_complete") {
        div.innerHTML = `
          <span class="item-name" style="color: #4ec9b0;"><span class="badge-dir">[DIR]</span> ${this.escapeHTML(item.name)}</span>
          <span class="item-meta" style="color: #569cd6; font-size: 11px;">Directory</span>
        `;
        div.onclick = () => {
          const q = item.quoteChar || '"';
          const needsQuotes = /[\s-]/.test(item.name) || !!item.quoteChar;
          const formatted = needsQuotes ? `${q}${item.name}${q}` : item.name;
          const cmd = item.cmdPrefix || "cd";
          this.input.value = `${cmd} ${formatted}`;
          this.hideSuggestions();
          this.input.focus();
          this.updateCaret();
        };
      } else if (item.type === "file_complete") {
        div.innerHTML = `
          <span class="item-name" style="color: #cccccc;"><span class="badge-file">[FILE]</span> ${this.escapeHTML(item.name)}</span>
          <span class="item-meta" style="color: #8b949e; font-size: 11px;">${item.length ? this.escapeHTML(item.length) + ' bytes' : 'File'}</span>
        `;
        div.onclick = () => {
          const q = item.quoteChar || '"';
          const needsQuotes = /[\s-]/.test(item.name) || !!item.quoteChar;
          const formatted = needsQuotes ? `${q}${item.name}${q}` : item.name;
          const cmd = item.cmdPrefix || "cat";
          this.input.value = `${cmd} ${formatted}`;
          this.hideSuggestions();
          this.input.focus();
          this.updateCaret();
        };
      } else if (item.type === "tree" || item.type === "dir") {
        const seg = item.path ? item.path.split("/").pop() : "";
        div.innerHTML = `
          <span class="item-name" style="color: #4ec9b0;"><span class="badge-dir">[DIR]</span> ${this.escapeHTML(seg)}</span>
          <span class="item-meta" style="color: #569cd6; font-size: 11px;">${this.escapeHTML(item.path)}</span>
        `;
        div.onclick = () => this.promptItemAction(item);
      } else {
        const seg = item.path ? item.path.split("/").pop() : "";
        const sizeStr = this.formatSize(item.size);
        div.innerHTML = `
          <span class="item-name" style="color: #e5c07b;"><span class="badge-file">[FILE]</span> ${this.escapeHTML(seg)}</span>
          <span class="item-meta" style="color: #8b949e; font-size: 11px;">${this.escapeHTML(sizeStr)}</span>
        `;
        div.onclick = () => this.promptItemAction(item);
      }

      this.suggestions.appendChild(div);
    });

    this.suggestions.style.display = "block";
    this.ensureSelectedVisible();
  }

  ensureSelectedVisible() {
    const activeElem = this.suggestions.children[this.selectedIndex];
    if (activeElem) {
      activeElem.scrollIntoView({ block: "nearest" });
    }
  }

  updateActiveSuggestion() {
    const children = this.suggestions.children;
    for (let i = 0; i < children.length; i++) {
      if (i === this.selectedIndex) {
        children[i].classList.add("active");
      } else {
        children[i].classList.remove("active");
      }
    }
    this.ensureSelectedVisible();
  }

  applySelectedSuggestion() {
    if (!this.filteredResults || this.filteredResults.length === 0) return;
    const selected = this.filteredResults[this.selectedIndex];
    if (!selected) return;

    if (selected.type === "cmd") {
      this.input.value = selected.usage ? selected.usage : `/${selected.name} `;
    } else if (selected.type === "dir_complete") {
      const q = selected.quoteChar || '"';
      const needsQuotes = /[\s-]/.test(selected.name) || !!selected.quoteChar;
      const formatted = needsQuotes ? `${q}${selected.name}${q}` : selected.name;
      const cmd = selected.cmdPrefix || "cd";
      this.input.value = `${cmd} ${formatted}`;
    } else if (selected.type === "file_complete") {
      const q = selected.quoteChar || '"';
      const needsQuotes = /[\s-]/.test(selected.name) || !!selected.quoteChar;
      const formatted = needsQuotes ? `${q}${selected.name}${q}` : selected.name;
      const cmd = selected.cmdPrefix || "cat";
      this.input.value = `${cmd} ${formatted}`;
    }
    this.updateCaret();
  }

  hideSuggestions() {
    this.suggestions.style.display = "none";
    this.suggestions.innerHTML = "";
    this.filteredResults = [];
    if (!this.grepActive && (!this.grepResults || this.grepResults.length === 0)) {
      this.closeUnifiedAssistant();
    }
  }

  async completeTerminalSignIn(username, role, uid, profileId = null) {
    const resolvedProfileId = profileId || usernameToProfileId(username);
    this.currentUser = username;
    this.currentRole = role;
    this.currentUid = uid;
    this.currentProfileId = resolvedProfileId;
    await saveSession(this.currentUser, this.currentRole, this.currentUid, resolvedProfileId);
    const presRes = await updatePresenceUser(this.currentUser, resolvedProfileId, this.currentUid);
    setupTerminationListener(resolvedProfileId);
    if (typeof window.__startPresenceSubscription === "function") {
      window.__startPresenceSubscription(resolvedProfileId, this.currentRole);
    }
    this.scheduleSessionExpiration(SESSION_TTL_MS);
    this.startSessionCountdown(true);

    this.mode = "INPUT";
    this.authMode = null;
    this.authState = null;
    this.isMaskedInput = false;
    this.rawPasswordBuffer = "";
    this.tempInitPassword = null;
    this.tempAuthPassword = null;
    this.pendingAuthUser = null;
    this.pendingUsername = "";
    this.pendingAuthRole = null;
    this.pendingOnboardingUid = null;
    this.pendingOnboardingProfileId = null;

    this.initPromptConfig();
    this.clearScreen();
    if (presRes && presRes.degraded) {
      this.appendRaw(`[!] Warning: Cloud presence sync is degraded (${presRes.error || "pending connection"}). Running in local session mode; background sync will retry automatically.\n\n`);
    }
  }

  async handleAuthSubmit(val) {
    if (this.authState === "AUTH_USERNAME") {
      const username = (val || "").trim();
      if (!username) return;
      this.appendRaw(`Enter Username: ${username}\n`);

      if (!isValidUsernameFormat(username)) {
        this.appendRaw(`[!] Invalid username format. Use letters, numbers, '-' or '_'.\n\n`);
        this.promptTextElement.textContent = "Enter Username: ";
        this.input.value = "";
        this.updateCaret();
        this.scrollBottom();
        return;
      }

      this.pendingAuthUser = username;
      this.pendingAuthRole = null;
      this.pendingOnboardingUid = null;
      this.pendingOnboardingProfileId = null;
      this.tempAuthPassword = null;
      this.authMode = "PASSWORD";
      this.authState = "AUTH_PASSWORD";
      this.promptTextElement.textContent = "Password: ";
      this.isMaskedInput = true;
      this.rawPasswordBuffer = "";
      this.input.value = "";
      this.updateCaret();
      this.scrollBottom();
    } else if (this.authState === "AUTH_PASSWORD") {
      let pwd = val || "";
      const mask = "*".repeat(pwd.length);
      this.appendRaw(`Password: ${mask}\n`);

      const enteredUser = this.pendingAuthUser;
      this.setInputDisabled(true);
      let authRes;
      try {
        authRes = await signInTerminalUser(enteredUser, pwd);
        if (authRes && authRes.success && authRes.mustChangePassword) {
          this.tempAuthPassword = pwd;
        }
      } catch (err) {
        authRes = {
          success: false,
          code: (err && err.code) || "auth/security-fatal",
          error: (err && err.message) || "Authentication initialization failed."
        };
      } finally {
        pwd = "";
        this.rawPasswordBuffer = "";
        this.setInputDisabled(false);
      }

      if (authRes && authRes.success) {
        if (authRes.mustChangePassword) {
          this.pendingOnboardingUid = authRes.uid;
          this.pendingOnboardingProfileId = authRes.profileId || usernameToProfileId(authRes.username);
          this.pendingAuthUser = authRes.username;
          this.pendingAuthRole = authRes.role;
          this.tempInitPassword = null;
          this.authMode = "INIT_PASSWORD";
          this.authState = "AUTH_INIT_PWD";
          this.appendRaw(
            `\n[*] Temporary password verified for '${authRes.username}'.\n` +
            `[*] First-time setup: Please create a personal password (min 8 characters).\n\n`
          );
          this.promptTextElement.textContent = "New Personal Password (min 8 characters): ";
          this.isMaskedInput = true;
          this.rawPasswordBuffer = "";
          this.input.value = "";
          this.updateCaret();
          this.scrollBottom();
        } else {
          this.tempAuthPassword = null;
          await this.completeTerminalSignIn(authRes.username, authRes.role, authRes.uid, authRes.profileId);
        }
      } else {
        this.tempAuthPassword = null;
        const msg = (authRes && authRes.error) ? authRes.error : "Authentication failed.";
        this.appendRaw(`[ERR] Authentication failed: ${msg}\n\n`);
        this.authMode = "USERNAME";
        this.authState = "AUTH_USERNAME";
        this.pendingAuthUser = null;
        this.pendingAuthRole = null;
        this.pendingOnboardingUid = null;
        this.pendingOnboardingProfileId = null;
        this.isMaskedInput = false;
        this.rawPasswordBuffer = "";
        this.promptTextElement.textContent = "Enter Username: ";
        this.input.value = "";
        this.updateCaret();
        this.scrollBottom();
      }
    } else if (this.authState === "AUTH_INIT_PWD") {
      const pwd = val || "";
      const mask = "*".repeat(pwd.length);
      this.appendRaw(`New Personal Password (min 8 characters): ${mask}\n`);
      if (pwd.length < 8) {
        this.appendRaw(`[!] Password must be at least 8 characters.\n\n`);
        this.authMode = "INIT_PASSWORD";
        this.authState = "AUTH_INIT_PWD";
        this.promptTextElement.textContent = "New Personal Password (min 8 characters): ";
        this.isMaskedInput = true;
        this.rawPasswordBuffer = "";
        this.input.value = "";
        this.updateCaret();
        this.scrollBottom();
        return;
      }
      this.tempInitPassword = pwd;
      this.authMode = "CONFIRM_PASSWORD";
      this.authState = "AUTH_CONFIRM_PWD";
      this.promptTextElement.textContent = "Confirm Personal Password: ";
      this.isMaskedInput = true;
      this.rawPasswordBuffer = "";
      this.input.value = "";
      this.updateCaret();
      this.scrollBottom();
    } else if (this.authState === "AUTH_CONFIRM_PWD") {
      let confirmPwd = val || "";
      const mask = "*".repeat(confirmPwd.length);
      this.appendRaw(`Confirm Personal Password: ${mask}\n`);

      if (confirmPwd !== this.tempInitPassword) {
        confirmPwd = "";
        this.tempInitPassword = null;
        this.appendRaw(`[!] Passwords do not match. Please try again.\n\n`);
        this.authMode = "INIT_PASSWORD";
        this.authState = "AUTH_INIT_PWD";
        this.promptTextElement.textContent = "New Personal Password (min 8 characters): ";
        this.isMaskedInput = true;
        this.rawPasswordBuffer = "";
        this.input.value = "";
        this.updateCaret();
        this.scrollBottom();
        return;
      }

      const tempCurrentPwd = this.tempAuthPassword;
      this.tempInitPassword = null;
      this.setInputDisabled(true);
      let onboardRes;
      try {
        onboardRes = await completeFirstTimeOnboarding(
          this.pendingOnboardingUid,
          this.pendingOnboardingProfileId,
          confirmPwd,
          confirmPwd,
          tempCurrentPwd
        );
      } finally {
        confirmPwd = "";
        this.rawPasswordBuffer = "";
      }
      this.setInputDisabled(false);

      if (onboardRes && onboardRes.success) {
        this.tempAuthPassword = null;
        this.appendRaw(`[OK] Personal password set successfully! Onboarding complete.\n\n`);
        await this.completeTerminalSignIn(
          this.pendingAuthUser,
          this.pendingAuthRole,
          this.pendingOnboardingUid,
          this.pendingOnboardingProfileId
        );
      } else if (onboardRes && onboardRes.stage === "profileFlagUpdate") {
        this.tempAuthPassword = null;
        this.appendRaw(
          `[!] WARNING: Your personal password verifier was prepared,\n` +
          `    but finalizing your account onboarding write failed (${onboardRes.error}).\n` +
          `[!] Onboarding is NOT yet complete. Press Enter to retry or Ctrl+C to sign out.\n\n`
        );
        this.authState = "AUTH_ONBOARD_FLAG_RETRY";
        this.isMaskedInput = false;
        this.rawPasswordBuffer = "";
        this.promptTextElement.textContent = "Press Enter to retry profile update (or Ctrl+C to sign out): ";
        this.input.value = "";
        this.updateCaret();
        this.scrollBottom();
      } else {
        const errMsg = (onboardRes && onboardRes.error) ? onboardRes.error : "Password update failed.";
        this.appendRaw(`[ERR] Password update failed: ${errMsg}\n\n`);
        if (onboardRes && onboardRes.requiresRecentLogin) {
          this.tempAuthPassword = null;
          await signOutTerminalUser();
          this.pendingOnboardingUid = null;
          this.pendingOnboardingProfileId = null;
          this.pendingAuthUser = null;
          this.pendingAuthRole = null;
          this.authState = "AUTH_USERNAME";
          this.isMaskedInput = false;
          this.promptTextElement.textContent = "Enter Username: ";
        } else {
          this.authState = "AUTH_INIT_PWD";
          this.isMaskedInput = true;
          this.promptTextElement.textContent = "New Personal Password (min 8 characters): ";
        }
        this.rawPasswordBuffer = "";
        this.input.value = "";
        this.updateCaret();
        this.scrollBottom();
      }
    } else if (this.authState === "AUTH_ONBOARD_FLAG_RETRY") {
      this.appendRaw(`\n`);
      this.setInputDisabled(true);
      const retryRes = await retryOnboardingFlagUpdate(this.pendingOnboardingUid);
      this.setInputDisabled(false);

      if (retryRes && retryRes.success) {
        this.appendRaw(`[OK] Profile onboarding flag updated! Entering terminal...\n\n`);
        await this.completeTerminalSignIn(
          this.pendingAuthUser,
          this.pendingAuthRole,
          this.pendingOnboardingUid,
          this.pendingOnboardingProfileId
        );
      } else {
        this.appendRaw(`[ERR] Retry failed: ${(retryRes && retryRes.error) || 'Network error'}. Press Enter to retry or Ctrl+C to sign out.\n\n`);
        this.input.value = "";
        this.updateCaret();
        this.scrollBottom();
      }
    }
  }

  async handlePassResetSubmit(val) {
    if (this.passResetState === "PASS_RESET_CURRENT") {
      const curPwd = val || "";
      this.appendRaw(`Current Password: ${"*".repeat(curPwd.length)}\n`);
      if (!curPwd) {
        this.appendRaw(`[!] Current password cannot be empty.\n`);
        this.renderPrompt("Current Password: ");
        this.updateCaret();
        this.scrollBottom();
        return;
      }
      this.tempCurrentPassword = curPwd;
      this.passResetState = "PASS_RESET_NEW";
      this.isMaskedInput = true;
      this.rawPasswordBuffer = "";
      this.renderPrompt("New Password (min 8 characters): ");
      this.updateCaret();
      this.scrollBottom();
    } else if (this.passResetState === "PASS_RESET_NEW") {
      const newPwd = val || "";
      this.appendRaw(`New Password (min 8 characters): ${"*".repeat(newPwd.length)}\n`);
      if (newPwd.length < 8) {
        this.appendRaw(`[!] Password must be at least 8 characters.\n\n`);
        this.renderPrompt("New Password (min 8 characters): ");
        this.isMaskedInput = true;
        this.rawPasswordBuffer = "";
        this.updateCaret();
        this.scrollBottom();
        return;
      }
      this.tempNewPassword = newPwd;
      this.passResetState = "PASS_RESET_CONFIRM";
      this.isMaskedInput = true;
      this.rawPasswordBuffer = "";
      this.renderPrompt("Confirm New Password: ");
      this.updateCaret();
      this.scrollBottom();
    } else if (this.passResetState === "PASS_RESET_CONFIRM") {
      let confirmPwd = val || "";
      this.appendRaw(`Confirm New Password: ${"*".repeat(confirmPwd.length)}\n`);

      if (confirmPwd !== this.tempNewPassword) {
        confirmPwd = "";
        this.tempNewPassword = null;
        this.appendRaw(`[!] New passwords do not match. Please try again.\n\n`);
        this.passResetState = "PASS_RESET_NEW";
        this.isMaskedInput = true;
        this.rawPasswordBuffer = "";
        this.renderPrompt("New Password (min 8 characters): ");
        this.updateCaret();
        this.scrollBottom();
        return;
      }

      let cur = this.tempCurrentPassword || "";
      let nxt = this.tempNewPassword || "";
      this.tempCurrentPassword = null;
      this.tempNewPassword = null;
      confirmPwd = "";
      this.rawPasswordBuffer = "";

      this.setInputDisabled(true);
      let res;
      const profileId = this.currentProfileId || (this.currentUser ? usernameToProfileId(this.currentUser) : null);
      try {
        res = await changeSignedInPassword(cur, nxt, nxt, profileId);
      } finally {
        cur = "";
        nxt = "";
      }
      this.setInputDisabled(false);

      this.isMaskedInput = false;
      this.passResetState = null;
      this.mode = "INPUT";

      if (res && res.success) {
        const subKey = res.profileId || profileId;
        if (subKey) {
          setupTerminationListener(subKey);
          if (typeof window !== "undefined" && typeof window.__startPresenceSubscription === "function") {
            window.__startPresenceSubscription(subKey, this.currentRole);
          }
        }
        this.appendRaw(`[OK] Password changed successfully. Other active sessions for your account have been invalidated.\n\n`);
      } else {
        this.appendRaw(`[ERR] Password change failed: ${(res && res.error) || 'Unknown error'}\n\n`);
      }
      this.updatePromptDisplay();
      this.updateCaret();
      this.scrollBottom();
    }
  }

  syncMaskedInputDisplay(caretPos = (this.rawPasswordBuffer || "").length) {
    if (!this.input) return;
    const masked = "*".repeat((this.rawPasswordBuffer || "").length);
    this.input.value = masked;
    if (typeof this.input.setSelectionRange === "function") {
      const clamped = Math.max(0, Math.min(caretPos, masked.length));
      try {
        this.input.setSelectionRange(clamped, clamped);
      } catch (e) {}
    }
    this.updateCaret();
  }

  insertMaskedText(text) {
    const clean = String(text || "").replace(/[\r\n]+/g, "");
    if (!clean) return;
    const buf = this.rawPasswordBuffer || "";
    const len = buf.length;
    const rawStart = this.input && typeof this.input.selectionStart === "number" ? this.input.selectionStart : len;
    const rawEnd = this.input && typeof this.input.selectionEnd === "number" ? this.input.selectionEnd : rawStart;
    const start = Math.max(0, Math.min(rawStart, len));
    const end = Math.max(start, Math.min(rawEnd, len));
    this.rawPasswordBuffer = buf.slice(0, start) + clean + buf.slice(end);
    this.syncMaskedInputDisplay(start + clean.length);
  }

  handleMaskedPaste(e) {
    if (!this.isMaskedInput || (this.mode !== "AUTH" && this.mode !== "PASS_RESET")) {
      return false;
    }
    if (this.isInputDisabled || (this.input && this.input.disabled)) {
      if (e && typeof e.preventDefault === "function") e.preventDefault();
      return true;
    }
    if (e && typeof e.preventDefault === "function") {
      e.preventDefault();
    }
    const clipData = (e && e.clipboardData) || (typeof window !== "undefined" ? window.clipboardData : null);
    const pastedText = clipData && typeof clipData.getData === "function" ? clipData.getData("text") : "";
    this.insertMaskedText(pastedText);
    return true;
  }

  handleKeyDown(e) {
    return this.handleKeydown(e);
  }

  handleKeydown(e) {
    markActive();

    // Global Ctrl+C prompt cancellation (Native PowerShell behavior)
    if (e.ctrlKey && (e.key === "c" || e.key === "C")) {
      const selection = window.getSelection ? window.getSelection().toString() : "";
      if (selection.length > 0) {
        return; // Allow native copy
      }
      if (this._logoutInProgress || this.authState === "AUTH_SIGNING_OUT" || this.isInputDisabled || (this.input && this.input.disabled)) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      this.handleCtrlC();
      return;
    }

    if (this.isInputDisabled || (this.input && this.input.disabled)) {
      e.preventDefault();
      return;
    }
    // Mode: AUTH or PASS_RESET (Masked & Unmasked Prompts)
    if (this.mode === "AUTH" || this.mode === "PASS_RESET") {
      if (this.isMaskedInput) {
        if (e.key === "Enter") {
          e.preventDefault();
          const pwd = this.rawPasswordBuffer;
          this.rawPasswordBuffer = "";
          this.input.value = "";
          if (this.mode === "PASS_RESET") {
            this.handlePassResetSubmit(pwd);
          } else {
            this.handleAuthSubmit(pwd);
          }
          return;
        }
        if (e.key === "Backspace") {
          e.preventDefault();
          const buf = this.rawPasswordBuffer || "";
          const len = buf.length;
          const rawStart = typeof this.input.selectionStart === "number" ? this.input.selectionStart : len;
          const rawEnd = typeof this.input.selectionEnd === "number" ? this.input.selectionEnd : rawStart;
          const start = Math.max(0, Math.min(rawStart, len));
          const end = Math.max(start, Math.min(rawEnd, len));
          if (end > start) {
            this.rawPasswordBuffer = buf.slice(0, start) + buf.slice(end);
            this.syncMaskedInputDisplay(start);
          } else if (start > 0) {
            this.rawPasswordBuffer = buf.slice(0, start - 1) + buf.slice(start);
            this.syncMaskedInputDisplay(start - 1);
          }
          return;
        }
        if (e.key === "Delete") {
          e.preventDefault();
          const buf = this.rawPasswordBuffer || "";
          const len = buf.length;
          const rawStart = typeof this.input.selectionStart === "number" ? this.input.selectionStart : len;
          const rawEnd = typeof this.input.selectionEnd === "number" ? this.input.selectionEnd : rawStart;
          const start = Math.max(0, Math.min(rawStart, len));
          const end = Math.max(start, Math.min(rawEnd, len));
          if (end > start) {
            this.rawPasswordBuffer = buf.slice(0, start) + buf.slice(end);
            this.syncMaskedInputDisplay(start);
          } else if (start < len) {
            this.rawPasswordBuffer = buf.slice(0, start) + buf.slice(start + 1);
            this.syncMaskedInputDisplay(start);
          }
          return;
        }
        if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
          e.preventDefault();
          this.insertMaskedText(e.key);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          this.rawPasswordBuffer = "";
          this.syncMaskedInputDisplay(0);
          return;
        }
        return;
      }

      if (e.key === "Enter") {
        e.preventDefault();
        const val = this.input.value.trim();
        this.input.value = "";
        if (this.mode === "PASS_RESET") {
          this.handlePassResetSubmit(val);
        } else {
          this.handleAuthSubmit(val);
        }
        return;
      }
      return;
    }

    // Mode: ACTION (1, 2, 3, 4, Escape)
    if (this.mode === "ACTION") {
      this.handleActionKeys(e);
      return;
    }

    // In-File Grep Guard on '$'
    if (this.grepActive) {
      if (e.key === "Enter") {
        e.preventDefault();
        this.executeDirectClone();
        return;
      }
      if (e.key === "0") {
        e.preventDefault();
        this.attachLocalFolder();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        this.hideGrepWarning();
        this.input.value = "";
        this.updateCaret();
        return;
      }
    }

    // Tier 1: Grep Navigation
    if (this.mode === "GREP_NAV") {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (this.grepResults && this.grepResults.length > 0) {
          this.grepSelectedIndex = (this.grepSelectedIndex + 1) % this.grepResults.length;
          this.renderGrepResults();
        }
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (this.grepResults && this.grepResults.length > 0) {
          this.grepSelectedIndex = (this.grepSelectedIndex - 1 + this.grepResults.length) % this.grepResults.length;
          this.renderGrepResults();
        }
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        this.openGrepActionBox();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        this.closeGrepResults();
        return;
      }
      return;
    }

    // Tier 2: Grep Context Action Box
    if (this.mode === "GREP_ACTION") {
      if (e.key === "1") {
        e.preventDefault();
        this.executeGrepAction(1);
        return;
      }
      if (e.key === "2") {
        e.preventDefault();
        this.executeGrepAction(2);
        return;
      }
      if (e.key === "3") {
        e.preventDefault();
        this.executeGrepAction(3);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        this.closeGrepActionBox();
        return;
      }
      return;
    }

    // Suggestions navigation (@ or / or Tab completion)
    if (this.suggestions.style.display === "block" && this.filteredResults.length > 0) {
      if (e.key === "Tab") {
        e.preventDefault();
        this.selectedIndex = (this.selectedIndex + 1) % this.filteredResults.length;
        this.updateActiveSuggestion();
        this.applySelectedSuggestion();
        return;
      }

      if (e.key === "ArrowDown") {
        e.preventDefault();
        this.selectedIndex = (this.selectedIndex + 1) % this.filteredResults.length;
        this.updateActiveSuggestion();
        this.applySelectedSuggestion();
        return;
      }

      if (e.key === "ArrowUp") {
        e.preventDefault();
        this.selectedIndex = (this.selectedIndex - 1 + this.filteredResults.length) % this.filteredResults.length;
        this.updateActiveSuggestion();
        this.applySelectedSuggestion();
        return;
      }

      if (e.key === "Enter") {
        e.preventDefault();
        const selected = this.filteredResults[this.selectedIndex];
        if (selected) {
          if (selected.type === "cmd") {
            this.input.value = selected.usage ? selected.usage : `/${selected.name} `;
            this.hideSuggestions();
            this.input.focus();
            this.updateCaret();
          } else if (selected.type === "dir_complete" || selected.type === "file_complete") {
            this.applySelectedSuggestion();
            this.hideSuggestions();
            this.input.focus();
            this.updateCaret();
          } else {
            this.promptItemAction(selected);
          }
        }
        return;
      }

      if (e.key === "Escape") {
        e.preventDefault();
        this.hideSuggestions();
        this.updateCaret();
        return;
      }
    }

    // Normal Command Line Navigation (History)
    if (e.key === "ArrowUp") {
      if (this.history.length > 0) {
        e.preventDefault();
        if (this.historyIndex === -1 || this.historyIndex >= this.history.length) {
          this.historyIndex = this.history.length - 1;
        } else if (this.historyIndex > 0) {
          this.historyIndex--;
        }
        this.input.value = this.history[this.historyIndex] || "";
        this.updateCaret();
      }
      return;
    }

    if (e.key === "ArrowDown") {
      if (this.history.length > 0 && this.historyIndex !== -1) {
        e.preventDefault();
        if (this.historyIndex < this.history.length - 1) {
          this.historyIndex++;
          this.input.value = this.history[this.historyIndex];
        } else {
          this.historyIndex = this.history.length;
          this.input.value = "";
        }
        this.updateCaret();
      }
      return;
    }

    // Tab autocomplete
    if (e.key === "Tab") {
      e.preventDefault();
      const currentVal = this.input.value;
      const trimmed = currentVal.trim();

      // 1. Context-aware directory autocomplete for cd / chdir / set-location
      const cdMatch = currentVal.match(/^(\s*(?:cd|chdir|set-location))(?:\s+(.*))?$/i);
      if (cdMatch) {
        const cmdPrefix = cdMatch[1].trim();
        const argPart = cdMatch[2] !== undefined ? cdMatch[2] : "";
        const cleanQuery = argPart.trim().replace(/^['"]+|['"]+$/g, "").toLowerCase();
        const quoteChar = argPart.startsWith("'") ? "'" : (argPart.startsWith('"') ? '"' : null);

        const dirs = this.getImmediateChildren(this.cwd).filter(c => c.isDir);
        const matches = dirs.filter(d => d.name.toLowerCase().startsWith(cleanQuery));

        if (matches.length === 1) {
          const targetName = matches[0].name;
          const q = quoteChar || '"';
          const needsQuotes = /[\s-]/.test(targetName) || !!quoteChar;
          const formatted = needsQuotes ? `${q}${targetName}${q}` : targetName;
          this.input.value = `${cmdPrefix} ${formatted}`;
          this.hideSuggestions();
          this.updateCaret();
          return;
        } else if (matches.length > 1) {
          this.filteredResults = matches.map(m => ({
            type: "dir_complete",
            name: m.name,
            cmdPrefix: cmdPrefix,
            quoteChar: quoteChar
          }));
          this.selectedIndex = 0;
          this.renderSuggestions();
          this.applySelectedSuggestion();
          return;
        }
        return;
      }

      // 2. Context-aware file autocomplete for cat / type / get-content
      const catMatch = currentVal.match(/^(\s*(?:cat|type|get-content))(?:\s+(.*))?$/i);
      if (catMatch) {
        const cmdPrefix = catMatch[1].trim();
        const argPart = catMatch[2] !== undefined ? catMatch[2] : "";
        const cleanQuery = argPart.trim().replace(/^['"]+|['"]+$/g, "").toLowerCase();
        const quoteChar = argPart.startsWith("'") ? "'" : (argPart.startsWith('"') ? '"' : null);

        const files = this.getImmediateChildren(this.cwd).filter(c => !c.isDir);
        const matches = files.filter(f => f.name.toLowerCase().startsWith(cleanQuery));

        if (matches.length === 1) {
          const targetName = matches[0].name;
          const q = quoteChar || '"';
          const needsQuotes = /[\s-]/.test(targetName) || !!quoteChar;
          const formatted = needsQuotes ? `${q}${targetName}${q}` : targetName;
          this.input.value = `${cmdPrefix} ${formatted}`;
          this.hideSuggestions();
          this.updateCaret();
          return;
        } else if (matches.length > 1) {
          this.filteredResults = matches.map(m => ({
            type: "file_complete",
            name: m.name,
            length: m.length,
            cmdPrefix: cmdPrefix,
            quoteChar: quoteChar
          }));
          this.selectedIndex = 0;
          this.renderSuggestions();
          this.applySelectedSuggestion();
          return;
        }
        return;
      }

      // 3. Global search on '@'
      if (trimmed.startsWith("@")) {
        const query = trimmed.slice(1).toLowerCase();
        this.currentQuery = query;
        this.filteredResults = this.items.filter(item => item.path.toLowerCase().includes(query));
        if (this.filteredResults.length > 0) {
          this.selectedIndex = 0;
          this.renderSuggestions();
        }
        return;
      }

      // 4. Fallback to known command autocomplete
      const knownCmds = [
        "ls", "dir", "clear", "cls", "help", "pwd", "cd", "cat", "type",
        "/clear", "/cls", "/re-fetch", "/cache", "/serve", 
        "/install-cisco-pkt-compatible", "/install-cisco-pkt", 
        "/install-winget", "/install-wt", "/install-pwsh", 
        "/set-user", "/set-drive", "/reset-prompt", "/help",
        "/reset-password", "/pass-reset", "/users", "/reset-user-pwd", "/add-user", "/remove-user",
        "/sessions", "/terminate", "/terminate-user",
        "/mount", "/mount-vfs", "/unmount", "/unmount-vfs", "/logout"
      ];
      const match = knownCmds.find(c => c.startsWith(trimmed.toLowerCase()) && c !== trimmed.toLowerCase());
      if (match) {
        this.input.value = match;
        this.updateCaret();
      }
      return;
    }

    // Submit command on Enter
    if (e.key === "Enter") {
      e.preventDefault();
      const cmd = this.input.value;
      if (cmd.trim().length > 0) {
        if (this.history.length === 0 || this.history[this.history.length - 1] !== cmd) {
          this.history.push(cmd);
        }
        this.historyIndex = this.history.length;
      }
      this.handleCommand(cmd.trim());
    }
  }

  /**
   * Updated 5-Option Action Prompt with zero emojis
   */
  promptItemAction(item) {
    this.activeItem = item;
    this.selectedItem = item;
    this.mode = "ACTION";
    this.actionMode = "ITEM";
    this.hideSuggestions();
    this.hideGrepWarning();

    if (item.type === "tree" || item.type === "dir") {
      this.actions.innerHTML = `
        <div class="action-header">
          Selected Directory: <strong style="color: #4ec9b0;">[DIR] ${this.escapeHTML(item.path)}</strong>
        </div>
        <div class="action-buttons-group">
          <span style="color: #aaaaaa; margin-right: 4px;">Choose action:</span>
          <button class="action-btn" data-action="1">[<span class="key-badge">1</span>] View on GitHub</button>
          <button class="action-btn" data-action="2">[<span class="key-badge">2</span>] Browse in Terminal (ls)</button>
          <button class="action-btn" data-action="3">[<span class="key-badge">3</span>] Copy Path</button>
          <button class="action-btn" data-action="Escape">[<span class="key-badge">ESC</span>] Cancel</button>
        </div>
      `;
    } else {
      const sizeStr = this.formatSize(item.size);
      this.actions.innerHTML = `
        <div class="action-header">
          Selected File: <strong style="color: #e5c07b;">[FILE] ${this.escapeHTML(item.path)}</strong> (${this.escapeHTML(sizeStr)})
        </div>
        <div class="action-buttons-group">
          <span style="color: #aaaaaa; margin-right: 4px;">Choose action:</span>
          <button class="action-btn" data-action="1">[<span class="key-badge">1</span>] View on GitHub</button>
          <button class="action-btn" data-action="2">[<span class="key-badge">2</span>] View Raw</button>
          <button class="action-btn" data-action="3">[<span class="key-badge">3</span>] Copy to Clipboard</button>
          <button class="action-btn" data-action="4">[<span class="key-badge">4</span>] Download</button>
          <button class="action-btn" data-action="Escape">[<span class="key-badge">ESC</span>] Cancel</button>
        </div>
      `;
    }

    this.actions.style.display = "block";
    this.scrollBottom();

    // Bind clicks on action buttons
    const buttons = this.actions.querySelectorAll(".action-btn");
    buttons.forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const action = btn.getAttribute("data-action");
        await this.executeAction(action);
      });
    });
  }

  async copyToClipboard(text) {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  }

  async executeAction(actionKey) {
    if (!this.activeItem) return;

    // History Tracking for @ Invocations
    const historyName = this.selectedItem ? (this.selectedItem.name || this.selectedItem.path.split("/").pop()) : (this.activeItem.name || this.activeItem.path.split("/").pop() || this.currentQuery);
    const historyCmd = `@${historyName || this.currentQuery || ""}`;
    if (historyCmd.length > 1) {
      if (this.history.length === 0 || this.history[this.history.length - 1] !== historyCmd) {
        this.history.push(historyCmd);
      }
      this.historyIndex = this.history.length;
    }

    const isDir = this.activeItem.type === "tree" || this.activeItem.type === "dir";
    const rawUrl = `https://raw.githubusercontent.com/${REPO_CONFIG.owner}/${REPO_CONFIG.repo}/${REPO_CONFIG.branch}/${this.activeItem.path}`;

    if (isDir) {
      if (actionKey === "1") {
        window.open(`https://github.com/${REPO_CONFIG.owner}/${REPO_CONFIG.repo}/tree/${REPO_CONFIG.branch}/${this.activeItem.path}`, "_blank");
        this.resetPrompt(`Opened GitHub tree: ${this.activeItem.path}`);
      } else if (actionKey === "2") {
        const selectedDirPath = this.activeItem.path;
        this.cwd = selectedDirPath;
        this.updatePromptDisplay();
        this.resetPrompt();
        this.runLs(this.cwd);
      } else if (actionKey === "3") {
        try {
          await this.copyToClipboard(this.activeItem.path);
          this.resetPrompt(`[OK] Path copied to clipboard: ${this.activeItem.path}`);
        } catch (err) {
          this.resetPrompt(`[!] Clipboard write failed: ${err.message}`);
        }
      } else if (actionKey === "Escape" || actionKey === "esc") {
        this.resetPrompt("Action aborted.");
      }
      return;
    }

    // File action keys
    if (actionKey === "1") {
      window.open(`https://github.com/${REPO_CONFIG.owner}/${REPO_CONFIG.repo}/blob/${REPO_CONFIG.branch}/${this.activeItem.path}`, "_blank");
      this.resetPrompt(`Opened GitHub view: ${this.activeItem.path}`);
    } else if (actionKey === "2") {
      window.open(rawUrl, "_blank");
      this.resetPrompt(`Opened Raw stream: ${this.activeItem.path}`);
    } else if (actionKey === "3") {
      try {
        const res = await fetch(rawUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        await this.copyToClipboard(text);
        this.resetPrompt(`[OK] Copied file content to clipboard: ${this.activeItem.path.split("/").pop()}`);
      } catch (err) {
        this.resetPrompt(`[!] Clipboard write failed: ${err.message}`);
      }
    } else if (actionKey === "4") {
      const filename = this.activeItem.path.split("/").pop();
      await this.downloadFile(this.activeItem.path, filename);
    } else if (actionKey === "Escape" || actionKey === "esc") {
      this.resetPrompt("Action aborted.");
    }
  }

  async handleActionKeys(e) {
    if (this.actionMode === "CISCO_PKT_COMPATIBLE") {
      if (e.key === "0" || e.key === "1" || e.key === "Escape") {
        e.preventDefault();
        await this.executeCiscoPktCompatibleSource(e.key);
      } else if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1) {
        e.preventDefault();
        this.appendRaw(`[!] Invalid selection '${e.key}'. Please select [0] for Cisco NetAcad, [1] for Google Drive, or [ESC] to cancel.\n`);
        this.scrollBottom();
      } else if (e.key === "Enter") {
        e.preventDefault();
        this.appendRaw(`[!] Please select [0] for Cisco NetAcad, [1] for Google Drive, or [ESC] to cancel.\n`);
        this.scrollBottom();
      }
      return;
    }

    if (this.actionMode === "SERVE_OS") {
      if (e.key === "1" || e.key === "2" || e.key === "3" || e.key === "Escape") {
        e.preventDefault();
        await this.executeServeOSAction(e.key);
      }
      return;
    }

    if (this.actionMode === "ITEM" && this.activeItem) {
      const isDir = this.activeItem.type === "tree" || this.activeItem.type === "dir";

      if (isDir) {
        if (e.key === "1" || e.key === "2" || e.key === "3" || e.key === "Escape") {
          e.preventDefault();
          await this.executeAction(e.key);
        }
      } else {
        if (e.key === "1" || e.key === "2" || e.key === "3" || e.key === "4" || e.key === "Escape") {
          e.preventDefault();
          await this.executeAction(e.key);
        }
      }
    }
  }

  /**
   * Interactive Multi-OS Standalone Launcher Modal
   */
  promptServeOSAction() {
    this.mode = "ACTION";
    this.actionMode = "SERVE_OS";
    this.activeItem = null;
    this.hideSuggestions();
    this.hideGrepWarning();

    this.actions.innerHTML = `
      <div class="action-header">
        <span class="ps-header" style="color: #4ec9b0; font-weight: bold;">Select Target OS for Local Standalone Launcher:</span>
      </div>
      <div class="action-buttons-group">
        <button class="action-btn" data-action="1">[<span class="key-badge">1</span>] Windows 10 / 11 (Google Drive ZIP package - extract &amp; run launch-terminal.bat)</button>
        <button class="action-btn" data-action="2">[<span class="key-badge">2</span>] Linux - Ubuntu / Debian (.sh script with apt &amp; Python/Java detection)</button>
        <button class="action-btn" data-action="3">[<span class="key-badge">3</span>] Linux - Fedora / RHEL / Generic (.sh script with dnf/pacman detection)</button>
        <button class="action-btn" data-action="Escape">[<span class="key-badge">ESC</span>] Cancel</button>
      </div>
    `;

    this.actions.style.display = "block";
    this.scrollBottom();

    // Bind clicks on action buttons
    const buttons = this.actions.querySelectorAll(".action-btn");
    buttons.forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const action = btn.getAttribute("data-action");
        await this.executeServeOSAction(action);
      });
    });
  }

  async executeServeOSAction(actionKey) {
    if (actionKey === "1") {
      this.triggerWindowsLauncherZipDownload();
      this.resetPrompt(
        "[OK] Initiated download for 'launch-terminal.zip' via Google Drive.\n" +
        "Target: Windows 10 / 11 (CMD & PowerShell Polyglot launcher package).\n\n" +
        "Instructions:\n" +
        "  1. Extract the downloaded 'launch-terminal.zip' archive.\n" +
        "  2. Open the extracted 'launch-terminal' folder and locate 'launch-terminal.bat'.\n" +
        "  3. Double-click 'launch-terminal.bat' to launch the desktop shell.\n\n" +
        `Manual Download Fallback (Google Drive Public Link):\n  ${WINDOWS_LAUNCHER_GDRIVE_ASSET.sharingUrl}`
      );
    } else if (actionKey === "2") {
      this.triggerUbuntuLauncherDownload();
      this.resetPrompt(
        "[OK] Generated and initiated download for 'launch-terminal-ubuntu.sh'.\n" +
        "Target: Linux - Ubuntu / Debian (.sh script with apt & Python/Java detection).\n" +
        "Run via: bash launch-terminal-ubuntu.sh"
      );
    } else if (actionKey === "3") {
      this.triggerLinuxLauncherDownload();
      this.resetPrompt(
        "[OK] Generated and initiated download for 'launch-terminal-linux.sh'.\n" +
        "Target: Linux - Fedora / RHEL / Arch / Generic (.sh script with dnf/pacman detection).\n" +
        "Run via: bash launch-terminal-linux.sh"
      );
    } else if (actionKey === "Escape" || actionKey === "esc") {
      this.resetPrompt("Launcher selection cancelled.");
    }
  }

  /**
   * Interactive Cisco Packet Tracer Compatible Source Selector
   * Pinned lab build: 9.0.1.0858 (Windows 64-bit)
   */
  promptCiscoPktCompatibleSource() {
    this.mode = "ACTION";
    this.actionMode = "CISCO_PKT_COMPATIBLE";
    this.activeItem = null;
    this.hideSuggestions();
    this.hideGrepWarning();

    this.actions.innerHTML = `
      <div class="action-header">
        <span class="ps-header" style="color: #4ec9b0; font-weight: bold;">CISCO PACKET TRACER &mdash; COMPATIBLE LAB BUILD</span><br>
        <span style="color: #aaaaaa; font-size: 12px;">Target Version: <strong>${COMPATIBLE_PKT_VERSION}</strong> &bull; Platform: Windows 64-bit</span>
      </div>
      <div class="action-buttons-group">
        <span style="color: #aaaaaa; margin-right: 4px;">Select your preferred download source:</span>
        <button class="action-btn" data-action="0">[<span class="key-badge">0</span>] Official Cisco NetAcad (Lab downloads page &bull; login required)</button>
        <button class="action-btn" data-action="1">[<span class="key-badge">1</span>] Google Drive Backup (Maintained direct installer &amp; ZIP)</button>
        <button class="action-btn" data-action="Escape">[<span class="key-badge">ESC</span>] Cancel</button>
      </div>
    `;

    this.actions.style.display = "block";
    this.scrollBottom();

    // Bind clicks on action buttons
    const buttons = this.actions.querySelectorAll(".action-btn");
    buttons.forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const action = btn.getAttribute("data-action");
        await this.executeCiscoPktCompatibleSource(action);
      });
    });
  }

  async executeCiscoPktCompatibleSource(actionKey) {
    if (actionKey === "0") {
      const url = "https://www.netacad.com/resources/lab-downloads?courseLang=en-US";
      let win = null;
      try {
        win = window.open(url, "_blank", "noopener,noreferrer");
      } catch (e) {
        win = null;
      }

      if (!win || win.closed || typeof win.closed === "undefined") {
        this.resetPrompt(
          `[WARN] Browser popup blocked when opening Cisco NetAcad.\n` +
          `[INFO] Please allow popups or navigate manually to:\n` +
          `       ${url}`
        );
      } else {
        this.resetPrompt(
          `[OK] Opened Cisco NetAcad download page.\n` +
          `[INFO] Sign in if requested.\n` +
          `[INFO] Select the Windows 64-bit Packet Tracer build ${COMPATIBLE_PKT_VERSION}.\n` +
          `[INFO] Verify the installer version before installing.`
        );
      }
    } else if (actionKey === "1") {
      const url = "https://drive.google.com/drive/folders/1dMXKnftWM1eCtRo2pAJkMBG7Cj34birR?usp=sharing";
      let win = null;
      try {
        win = window.open(url, "_blank", "noopener,noreferrer");
      } catch (e) {
        win = null;
      }

      if (!win || win.closed || typeof win.closed === "undefined") {
        this.resetPrompt(
          `[WARN] Browser popup blocked when opening Google Drive backup.\n` +
          `[INFO] Please allow popups or navigate manually to:\n` +
          `       ${url}`
        );
      } else {
        this.resetPrompt(
          `[OK] Opened Google Drive backup folder.\n` +
          `[INFO] Choose the Windows direct installer or ZIP backup.\n` +
          `[INFO] Confirm the target build is ${COMPATIBLE_PKT_VERSION}.`
        );
      }
    } else if (actionKey === "Escape" || actionKey === "esc") {
      this.resetPrompt("[INFO] Cisco Packet Tracer download selection cancelled.");
    }
  }

  /**
   * Normalizes any input string to clean Windows CRLF line endings (\r\n)
   * Prevents double carriage returns (\r\r\n) and bare LFs
   */
  toCrlf(str) {
    if (typeof str !== "string") return "";
    return str.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n/g, "\r\n");
  }

  /**
   * Normalizes any input string to clean Unix LF line endings (\n)
   * Strips all carriage returns (\r)
   */
  toLf(str) {
    if (typeof str !== "string") return "";
    return str.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  }

  /**
   * Unified asynchronous script download helper with persistent custom caret focus restoration
   * Ensures Windows-compatible CRLF line endings for batch files and LF for shell scripts
   */
  triggerScriptDownload(filename, content, mime = "text/plain;charset=utf-8") {
    try {
      let finalContent = content;
      if (filename.endsWith(".bat") || filename.endsWith(".cmd")) {
        finalContent = this.toCrlf(content);
      } else if (filename.endsWith(".sh")) {
        finalContent = this.toLf(content);
      }
      const blob = new Blob([finalContent], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);

      requestAnimationFrame(() => {
        try {
          a.click();
        } finally {
          if (a.parentNode) {
            document.body.removeChild(a);
          }
          setTimeout(() => URL.revokeObjectURL(url), 2000);

          // Immediately restore input focus and custom block caret
          setTimeout(() => {
            if (this.input) {
              this.input.focus();
              this.updateCaret();
              this.scrollBottom();
            }
          }, 50);
        }
      });
    } catch (err) {
      this.appendRaw(`[ERR] Failed to trigger script download: ${err.message}\n\n`);
    }
  }

  /**
   * Standalone Multi-Platform Script Generators
   */
  generateWindowsLauncherScript() {
    return this.toCrlf(`@echo off
setlocal enabledelayedexpansion
title Windows 11 Terminal - Standalone Launcher
cd /d "%~dp0"

echo ====================================================================
echo   [WIN] Windows 11 Terminal (PowerShell 7.6.9) Local Launcher
echo   Repository: ${REPO_CONFIG.owner}/${REPO_CONFIG.repo}
echo ====================================================================
echo.

:: Windows Version Detection
set WIN_VER=Windows 10
for /f "tokens=3" %%i in ('reg query "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" /v CurrentBuildNumber 2^>nul') do (
    if %%i geq 22000 (
        set WIN_VER=Windows 11
    )
)
echo [INFO] Detected OS: %WIN_VER%

:: Windows Terminal [wt.exe] Verification & Auto-Baselining
where wt.exe >nul 2>&1
if errorlevel 1 (
    echo [INFO] Windows Terminal not found. Checking winget...
    where winget.exe >nul 2>&1
    if not errorlevel 1 (
        echo [*] Installing Windows Terminal via winget...
        winget install --id Microsoft.WindowsTerminal -e --silent --accept-source-agreements --accept-package-agreements
        where wt.exe >nul 2>&1
        if not errorlevel 1 (
            echo [OK] Windows Terminal installed and verified.
        ) else (
            echo [INFO] Windows Terminal installed. A terminal restart may be required to refresh PATH.
        )
    ) else (
        echo [INFO] Winget not found. Use '/install-winget' or '/install-wt' in terminal for installer scripts.
    )
) else (
    echo [OK] Windows Terminal [wt.exe] verified.
)

:: PowerShell 7 vs 5.1 Verification
where pwsh.exe >nul 2>&1
if not errorlevel 1 (
    echo [OK] Modern PowerShell 7 [pwsh.exe] verified.
    set PS_BIN=pwsh.exe
) else (
    echo [INFO] Modern PowerShell 7 not found. Using Windows PowerShell 5.1 fallback.
    set PS_BIN=powershell.exe
)

echo.
echo [*] Searching for available local port [8000-8010]...

:: Detect available port without killing unrelated processes
set PORT=
for /f "usebackq" %%p in (\`powershell -NoProfile -Command "$port = 8000; while ($port -le 8010) { $conns = Get-NetTCPConnection -LocalPort $port -ErrorAction SilentlyContinue; if (-not $conns) { Write-Output $port; break }; $port++ }"\`) do set PORT=%%p

if not defined PORT (
    echo [ERR] Ports 8000 through 8010 are all occupied by active processes.
    echo [ERR] Please free a port or close conflicting applications before launching.
    pause
    exit /b 1
)

set HOST=127.0.0.1
set URL=http://%HOST%:%PORT%
echo [OK] Selected available port: %PORT%

echo [*] Initializing local HTTP server on port %PORT%...
set SERVER_PID=

:: Check Python runtime
where python >nul 2>&1
if not errorlevel 1 (
    echo [OK] Detected Python runtime. Starting server...
    for /f "usebackq" %%p in (\`powershell -NoProfile -Command "$p = Start-Process -FilePath 'python' -ArgumentList @('-m', 'http.server', '%PORT%', '--bind', '%HOST%') -PassThru -WindowStyle Hidden; if ($p) { $p.Id }"\`) do set SERVER_PID=%%p
    goto :server_started
)

:: Check Node.js / npx runtime
where npx.cmd >nul 2>&1
if not errorlevel 1 (
    echo [OK] Detected Node.js / npx runtime. Starting server...
    for /f "usebackq" %%p in (\`powershell -NoProfile -Command "$p = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', 'npx', '--yes', 'serve', '-l', 'tcp://%HOST%:%PORT%', '.') -PassThru -WindowStyle Hidden; if ($p) { $p.Id }"\`) do set SERVER_PID=%%p
    goto :server_started
)

:: Check PHP CLI runtime
where php.exe >nul 2>&1
if not errorlevel 1 (
    echo [OK] Detected PHP CLI runtime. Starting server...
    for /f "usebackq" %%p in (\`powershell -NoProfile -Command "$p = Start-Process -FilePath 'php' -ArgumentList @('-S', '%HOST%:%PORT%') -PassThru -WindowStyle Hidden; if ($p) { $p.Id }"\`) do set SERVER_PID=%%p
    goto :server_started
)

:: Fallback: Built-in Windows PowerShell HttpListener
echo [OK] Starting built-in Windows PowerShell HttpListener fallback server...
for /f "usebackq" %%p in (\`powershell -NoProfile -Command "$cmd = '$port = %PORT%; $listener = New-Object System.Net.HttpListener; $listener.Prefixes.Add(''http://%HOST%:'' + $port + ''/''); $listener.Start(); while ($listener.IsListening) { try { $ctx = $listener.GetContext(); $req = $ctx.Request; $res = $ctx.Response; $rel = $req.Url.LocalPath.TrimStart(''/''); if ([string]::IsNullOrEmpty($rel)) { $rel = ''index.html'' }; $filePath = Join-Path (Get-Location) $rel.Replace(''/'', ''\\''); if (Test-Path $filePath -PathType Leaf) { $ext = [System.IO.Path]::GetExtension($filePath).ToLower(); $mime = switch ($ext) { ''.html'' { ''text/html; charset=utf-8'' } ''.css'' { ''text/css; charset=utf-8'' } ''.js'' { ''application/javascript; charset=utf-8'' } ''.json'' { ''application/json; charset=utf-8'' } ''.png'' { ''image/png'' } ''.jpg'' { ''image/jpeg'' } ''.svg'' { ''image/svg+xml'' } default { ''application/octet-stream'' } }; $res.ContentType = $mime; $bytes = [System.IO.File]::ReadAllBytes($filePath); $res.ContentLength64 = $bytes.Length; $res.OutputStream.Write($bytes, 0, $bytes.Length); } else { $res.StatusCode = 404; $msg = [System.Text.Encoding]::UTF8.GetBytes(''404 Not Found''); $res.OutputStream.Write($msg, 0, $msg.Length); }; $res.OutputStream.Close(); } catch {} }'; $p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $cmd) -PassThru -WindowStyle Hidden; if ($p) { $p.Id }"\`) do set SERVER_PID=%%p

:server_started
if not defined SERVER_PID (
    echo [ERR] Failed to start local server process.
    pause
    exit /b 1
)
echo [OK] Server process spawned with PID %SERVER_PID%.

:: Bounded server readiness verification [up to 15 seconds]
echo [*] Verifying server readiness at %URL%...
set SERVER_READY=0
for /l %%i in (1,1,15) do (
    if "!SERVER_READY!"=="0" (
        powershell -NoProfile -Command "try { $req = [System.Net.HttpWebRequest]::Create('%URL%'); $req.Timeout = 2000; $res = $req.GetResponse(); if ([int]$res.StatusCode -eq 200) { $res.Close(); exit 0 } else { $res.Close(); exit 1 } } catch { exit 1 }" >nul 2>&1
        if not errorlevel 1 (
            set SERVER_READY=1
        ) else (
            timeout /t 1 /nobreak >nul
        )
    )
)

if not "%SERVER_READY%"=="1" (
    echo [ERR] Local server failed to respond at %URL% within 15 seconds.
    goto :cleanup
)
echo [OK] Local server confirmed responding at %URL%.

:: Desktop App Launch Hierarchy
echo [*] Launching desktop application...

:: Tier 1: Python pywebview
python -c "import webview" >nul 2>&1
if not errorlevel 1 (
    echo [OK] Launching via pywebview desktop shell...
    python -c "import webview; webview.create_window('PowerShell 7.6.9', '%URL%', width=1100, height=680); webview.start()"
    goto :cleanup
)

:: Tier 2: Edge App Mode [Standalone window]
where msedge.exe >nul 2>&1
if not errorlevel 1 (
    echo [OK] Launching standalone Edge App Mode [1100x680]...
    start "" msedge.exe --app=%URL% --window-size=1100,680
    goto :await_exit
)

if exist "%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe" (
    echo [OK] Launching standalone Edge App Mode [1100x680]...
    start "" "%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe" --app=%URL% --window-size=1100,680
    goto :await_exit
)
if exist "%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe" (
    echo [OK] Launching standalone Edge App Mode [1100x680]...
    start "" "%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe" --app=%URL% --window-size=1100,680
    goto :await_exit
)

:: Tier 3: Chrome App Mode fallback
where chrome.exe >nul 2>&1
if not errorlevel 1 (
    echo [OK] Launching Chrome App Mode [1100x680]...
    start "" chrome.exe --app=%URL% --window-size=1100,680
    goto :await_exit
)

:: Tier 4: Default Browser Fallback
echo [OK] Launching in default web browser...
start "" "%URL%"

:await_exit
echo.
echo ====================================================================
echo   [RUNNING] Windows 11 Terminal is active at %URL%
echo.
echo   Keep this launcher window open while using the application.
echo   To stop the server and exit:
echo     1. Close the terminal application window.
echo     2. Press any key in this console window.
echo ====================================================================
pause >nul
goto :cleanup

:cleanup
echo.
echo [*] Shutting down local server...
if defined SERVER_PID (
    echo [*] Terminating owned server process tree [PID: %SERVER_PID%]...
    taskkill /T /F /PID %SERVER_PID% >nul 2>&1
    powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq %SERVER_PID% } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Stop-Process -Id %SERVER_PID% -Force -ErrorAction SilentlyContinue" >nul 2>&1
)
if defined PORT (
    powershell -NoProfile -Command "$retry = 0; while ($retry -lt 10) { $conns = Get-NetTCPConnection -LocalPort %PORT% -ErrorAction SilentlyContinue; if (-not $conns) { break }; Start-Sleep -Milliseconds 200; $retry++ }" >nul 2>&1
)
echo [OK] Server terminated cleanly.
exit /b 0
`);
  }
  generateUbuntuLauncherScript() {
    return `#!/usr/bin/env bash
# ====================================================================
#   [LINUX] Ubuntu / Debian Local Standalone Launcher
#   Repository: ${REPO_CONFIG.owner}/${REPO_CONFIG.repo}
# ====================================================================

set -e

PORT=8000
URL="http://localhost:\$PORT"
SCRIPT_DIR="\$(cd "\$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
cd "\$SCRIPT_DIR"

echo "===================================================================="
echo "  [LINUX] Windows 11 Terminal (PowerShell 7.6.9) Local Launcher"
echo "  Target: Ubuntu / Debian / Linux Mint"
echo "===================================================================="
echo ""

# Process cleanup trap
cleanup() {
    echo ""
    echo "[*] Shutting down background server (PID: \$SERVER_PID)..."
    if [ -n "\$SERVER_PID" ]; then
        kill "\$SERVER_PID" 2>/dev/null || true
    fi
    if command -v fuser >/dev/null 2>&1; then
        fuser -k "\$PORT/tcp" 2>/dev/null || true
    fi
    echo "[OK] Server terminated cleanly."
}
trap cleanup EXIT INT TERM

# Check for existing process on port
if command -v fuser >/dev/null 2>&1; then
    fuser -k "\$PORT/tcp" 2>/dev/null || true
fi

# Detect Runtime & Start Server
SERVER_PID=""
if command -v python3 >/dev/null 2>&1; then
    echo "[OK] Detected Python 3 runtime."
    python3 -m http.server "\$PORT" >/dev/null 2>&1 &
    SERVER_PID=\$!
elif command -v node >/dev/null 2>&1 && command -v npx >/dev/null 2>&1; then
    echo "[OK] Detected Node.js / npx runtime."
    npx --yes serve -l "\$PORT" . >/dev/null 2>&1 &
    SERVER_PID=\$!
elif command -v php >/dev/null 2>&1; then
    echo "[OK] Detected PHP CLI runtime."
    php -S "localhost:\$PORT" >/dev/null 2>&1 &
    SERVER_PID=\$!
else
    echo "[ERR] No Python 3, Node.js, or PHP found."
    echo "[INFO] Install Python 3 using: sudo apt-get update && sudo apt-get install -y python3"
    exit 1
fi

sleep 1.5

# Desktop App Launch Hierarchy
echo "[*] Launching application..."

if command -v python3 >/dev/null 2>&1 && python3 -c "import webview" 2>/dev/null; then
    echo "[OK] Launching via pywebview desktop window (1100x680)..."
    python3 -c "import webview; webview.create_window('PowerShell 7.6.9', '\$URL', width=1100, height=680); webview.start()"
elif command -v google-chrome >/dev/null 2>&1; then
    echo "[OK] Launching Google Chrome App Mode..."
    google-chrome --app="\$URL" --window-size=1100,680
elif command -v chromium-browser >/dev/null 2>&1; then
    echo "[OK] Launching Chromium App Mode..."
    chromium-browser --app="\$URL" --window-size=1100,680
elif command -v chromium >/dev/null 2>&1; then
    echo "[OK] Launching Chromium App Mode..."
    chromium --app="\$URL" --window-size=1100,680
elif command -v xdg-open >/dev/null 2>&1; then
    echo "[OK] Launching default system browser via xdg-open..."
    xdg-open "\$URL"
    echo ""
    echo "===================================================================="
    echo "  Server running at \$URL"
    echo "  Press [ENTER] to stop server and exit."
    echo "===================================================================="
    read -r
else
    echo "[OK] Server listening at \$URL"
    echo "Press [ENTER] to stop server and exit."
    read -r
fi
`;
  }

  generateLinuxLauncherScript() {
    return `#!/usr/bin/env bash
# ====================================================================
#   [LINUX] Fedora / RHEL / Arch / Generic Local Standalone Launcher
#   Repository: ${REPO_CONFIG.owner}/${REPO_CONFIG.repo}
# ====================================================================

set -e

PORT=8000
URL="http://localhost:\$PORT"
SCRIPT_DIR="\$(cd "\$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
cd "\$SCRIPT_DIR"

echo "===================================================================="
echo "  [LINUX] Windows 11 Terminal (PowerShell 7.6.9) Local Launcher"
echo "  Target: Fedora / RHEL / Arch / Generic Linux"
echo "===================================================================="
echo ""

# Package Manager Detection
if command -v dnf >/dev/null 2>&1; then
    PKG_MGR="dnf"
elif command -v pacman >/dev/null 2>&1; then
    PKG_MGR="pacman"
elif command -v zypper >/dev/null 2>&1; then
    PKG_MGR="zypper"
else
    PKG_MGR="generic"
fi
echo "[INFO] Detected package manager: \$PKG_MGR"

# Process cleanup trap
cleanup() {
    echo ""
    echo "[*] Shutting down background server (PID: \$SERVER_PID)..."
    if [ -n "\$SERVER_PID" ]; then
        kill "\$SERVER_PID" 2>/dev/null || true
    fi
    if command -v fuser >/dev/null 2>&1; then
        fuser -k "\$PORT/tcp" 2>/dev/null || true
    fi
    echo "[OK] Server terminated cleanly."
}
trap cleanup EXIT INT TERM

# Clear existing process on port
if command -v fuser >/dev/null 2>&1; then
    fuser -k "\$PORT/tcp" 2>/dev/null || true
fi

# Detect Runtime & Start Server
SERVER_PID=""
if command -v python3 >/dev/null 2>&1; then
    echo "[OK] Detected Python 3 runtime."
    python3 -m http.server "\$PORT" >/dev/null 2>&1 &
    SERVER_PID=\$!
elif command -v node >/dev/null 2>&1 && command -v npx >/dev/null 2>&1; then
    echo "[OK] Detected Node.js / npx runtime."
    npx --yes serve -l "\$PORT" . >/dev/null 2>&1 &
    SERVER_PID=\$!
elif command -v php >/dev/null 2>&1; then
    echo "[OK] Detected PHP CLI runtime."
    php -S "localhost:\$PORT" >/dev/null 2>&1 &
    SERVER_PID=\$!
else
    echo "[ERR] No Python 3, Node.js, or PHP found."
    if [ "\$PKG_MGR" = "dnf" ]; then
        echo "[INFO] Install Python 3 using: sudo dnf install python3"
    elif [ "\$PKG_MGR" = "pacman" ]; then
        echo "[INFO] Install Python 3 using: sudo pacman -S python"
    fi
    exit 1
fi

sleep 1.5

# Desktop App Launch Hierarchy
echo "[*] Launching application..."

if command -v python3 >/dev/null 2>&1 && python3 -c "import webview" 2>/dev/null; then
    echo "[OK] Launching via pywebview desktop window (1100x680)..."
    python3 -c "import webview; webview.create_window('PowerShell 7.6.9', '\$URL', width=1100, height=680); webview.start()"
elif command -v google-chrome >/dev/null 2>&1; then
    echo "[OK] Launching Google Chrome App Mode..."
    google-chrome --app="\$URL" --window-size=1100,680
elif command -v chromium-browser >/dev/null 2>&1; then
    echo "[OK] Launching Chromium App Mode..."
    chromium-browser --app="\$URL" --window-size=1100,680
elif command -v chromium >/dev/null 2>&1; then
    echo "[OK] Launching Chromium App Mode..."
    chromium --app="\$URL" --window-size=1100,680
elif command -v xdg-open >/dev/null 2>&1; then
    echo "[OK] Launching default system browser via xdg-open..."
    xdg-open "\$URL"
    echo ""
    echo "===================================================================="
    echo "  Server running at \$URL"
    echo "  Press [ENTER] to stop server and exit."
    echo "===================================================================="
    read -r
else
    echo "[OK] Server listening at \$URL"
    echo "Press [ENTER] to stop server and exit."
    read -r
fi
`;
  }

  generateInstallCiscoPktScript() {
    return this.toCrlf(`@echo off
setlocal enabledelayedexpansion
title Cisco Packet Tracer (Latest Release) Installer Workflow
cd /d "%~dp0"

echo ====================================================================
echo   [WIN] Cisco Packet Tracer Latest Release Installer Workflow
echo ====================================================================
echo.

:: 1. Self-Elevation Check
net session >nul 2>&1
if !errorlevel! neq 0 (
    echo [INFO] Requesting Administrator elevation...
    powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process cmd -ArgumentList '/c \"\"%~f0\"\"' -Verb RunAs"
    exit /b
)

:: 2. Registry Scan for Existing Packet Tracer Installations
echo [*] Scanning Windows Registry for installed Cisco Packet Tracer versions...
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "$keys = @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); " ^
  "$installed = Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*Packet Tracer*' }; " ^
  "if ($installed) { " ^
  "  foreach ($app in $installed) { " ^
  "    Write-Host ('[INFO] Detected: ' + $app.DisplayName + ' | Version: ' + $app.DisplayVersion + ' | Location: ' + $app.InstallLocation); " ^
  "  } " ^
  "} else { " ^
  "  Write-Host '[INFO] No existing Cisco Packet Tracer installation detected in registry.'; " ^
  "}"

:: 3. Distribution Policy & User-Assisted Download Workflow
echo.
echo ====================================================================
echo   CISCO DISTRIBUTION NOTICE
echo   Cisco Packet Tracer is proprietary software requiring an active
echo   Cisco Networking Academy (NetAcad) account and license agreement.
echo   Automated public unauthenticated mirrors or package-manager packages
echo   are prohibited and untrusted by Cisco.
echo ====================================================================
echo.
echo [1] Opening official Cisco NetAcad lab downloads page...
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "Start-Process 'https://www.netacad.com/resources/lab-downloads?courseLang=en-US'"

echo.
echo [2] Please sign in to Cisco NetAcad and download the latest Windows 64-bit installer.
echo     Once downloaded, provide the path to the installer executable.
echo.

set /p INSTALLER_PATH="Enter full path to downloaded installer (or press ENTER to scan Downloads folder): "
if "!INSTALLER_PATH!"=="" (
    for /f "delims=" %%f in ('powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "$dl = [Environment]::GetFolderPath('UserProfile') + '\\Downloads'; Get-ChildItem -Path $dl -Filter '*PacketTracer*.exe' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -ExpandProperty FullName -First 1"') do (
        set INSTALLER_PATH=%%f
    )
)

if "!INSTALLER_PATH!"=="" (
    echo [ERR] No Cisco Packet Tracer installer found in Downloads.
    echo [INFO] Please download the installer from NetAcad and run this script again.
    echo.
    pause
    exit /b 1
)

set INSTALLER_PATH=!INSTALLER_PATH:"=!

if not exist "!INSTALLER_PATH!" (
    echo [ERR] Specified installer does not exist: !INSTALLER_PATH!
    pause
    exit /b 1
)

echo.
echo [*] Inspecting and verifying installer: !INSTALLER_PATH!
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "$file = '!INSTALLER_PATH!'; " ^
  "if (!(Test-Path $file)) { Write-Host '[ERR] File not found.'; exit 1 }; " ^
  "$len = (Get-Item $file).Length; " ^
  "if ($len -lt 50000000) { Write-Host ('[ERR] File size (' + [math]::Round($len/1MB,2) + ' MB) is too small to be a valid Packet Tracer installer.'); exit 1 }; " ^
  "$sig = Get-AuthenticodeSignature -FilePath $file; " ^
  "Write-Host ('[INFO] Signature Status : ' + $sig.Status); " ^
  "if ($sig.SignerCertificate) { Write-Host ('[INFO] Signer Certificate: ' + $sig.SignerCertificate.Subject) }; " ^
  "if ($sig.Status -ne 'Valid') { Write-Host '[WARN] Authenticode signature is not valid or untrusted.'; }; " ^
  "$fvi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($file); " ^
  "Write-Host ('[INFO] Installer Product : ' + $fvi.ProductName + ' (v' + $fvi.ProductVersion + ')'); " ^
  "exit 0"

if !errorlevel! neq 0 (
    echo [ERR] Installer validation failed. Refusing to execute unverified binary.
    pause
    exit /b 1
)

echo.
echo [*] Proceeding with Cisco Packet Tracer installation...
echo [*] Launching installer: "!INSTALLER_PATH!"
"!INSTALLER_PATH!" /NORESTART

:VERIFY_LATEST
echo.
echo [*] Verifying Cisco Packet Tracer installation...
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "$pf = [Environment]::GetFolderPath('ProgramFiles'); $pfx86 = [Environment]::GetFolderPath('ProgramFilesX86'); " ^
  "$paths = @($pf, $pfx86) | Where-Object { $_ } | ForEach-Object { Get-ChildItem -Path $_ -Filter 'Cisco Packet Tracer*' -Directory -ErrorAction SilentlyContinue }; " ^
  "$pt = $paths | ForEach-Object { Get-ChildItem -Path $_.FullName -Filter 'PacketTracer.exe' -Recurse -ErrorAction SilentlyContinue } | Select-Object -First 1; " ^
  "if ($pt) { " ^
  "  $fvi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($pt.FullName); " ^
  "  Write-Host ('[OK] Cisco Packet Tracer verified at: ' + $pt.FullName); " ^
  "  Write-Host ('[OK] Binary Product Version: ' + $fvi.ProductVersion); " ^
  "  exit 0; " ^
  "} else { " ^
  "  Write-Host '[WARN] PacketTracer.exe not found in standard directories. A reboot may be required.'; " ^
  "  exit 1; " ^
  "}"

if !errorlevel! equ 0 (
    echo [OK] Cisco Packet Tracer installation verified successfully!
) else (
    echo [WARN] Verification could not locate PacketTracer.exe. Please verify manually.
)

echo.
pause
exit /b !errorlevel!
`);
  }

  generateInstallWingetScript() {
    return this.toCrlf(`@echo off
setlocal enabledelayedexpansion
title Windows Package Manager (winget) Installer & Upgrader
cd /d "%~dp0"

echo ====================================================================
echo   [WIN] Windows Package Manager (winget) Automated Engine
echo ====================================================================
echo.

:: 1. Existing Installation & Health Verification
where winget.exe >nul 2>nul
if !errorlevel! equ 0 (
    powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
      "try { " ^
      "  $v = winget --version 2>$null; " ^
      "  $pkg = Get-AppxPackage Microsoft.DesktopAppInstaller -ErrorAction SilentlyContinue; " ^
      "  if ($v -and $pkg) { " ^
      "    Write-Host ('[OK] Detected healthy winget.exe (Client: ' + $v + ' | Package: ' + $pkg.Version + ')'); " ^
      "    exit 0; " ^
      "  } else { exit 1 }; " ^
      "} catch { exit 1 }"
    if !errorlevel! equ 0 (
        echo [*] Checking for Windows Package Manager updates via winget...
        winget upgrade --id Microsoft.DesktopAppInstaller -e --silent --accept-source-agreements --accept-package-agreements
        if !errorlevel! equ 0 (
            echo [OK] Windows Package Manager is up to date!
        ) else (
            echo [INFO] winget upgrade completed or already on latest release.
        )
        echo.
        pause
        exit /b 0
    )
)

echo [WARN] winget.exe not found or requires installation/repair.
echo [*] Starting AppX Deployment Service (AppXSvc)...
net start AppXSvc >nul 2>&1

:: Create unique temporary directory
for /f "delims=" %%g in ('powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "[System.Guid]::NewGuid().ToString()"') do set UNIQUE_ID=%%g
set TMP_DIR=%TEMP%\\ProgrammingRelated\\Installer\\winget_!UNIQUE_ID!
mkdir "!TMP_DIR!" 2>nul

echo [*] Resolving latest official DesktopAppInstaller release and architecture prerequisites...
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop'; " ^
  "try { " ^
  "  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; " ^
  "  $arch = if ([System.Environment]::Is64BitOperatingSystem) { if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' } } else { 'x86' }; " ^
  "  Write-Host ('[INFO] Detected Native Architecture: ' + $arch); " ^
  "  $vclibsUrl = switch ($arch) { " ^
  "    'arm64' { 'https://aka.ms/Microsoft.VCLibs.arm64.14.00.Desktop.appx' } " ^
  "    'x86'   { 'https://aka.ms/Microsoft.VCLibs.x86.14.00.Desktop.appx' } " ^
  "    default { 'https://aka.ms/Microsoft.VCLibs.x64.14.00.Desktop.appx' } " ^
  "  }; " ^
  "  $uiXamlUrl = switch ($arch) { " ^
  "    'arm64' { 'https://github.com/microsoft/microsoft-ui-xaml/releases/download/v2.8.6/Microsoft.UI.Xaml.2.8.arm64.appx' } " ^
  "    'x86'   { 'https://github.com/microsoft/microsoft-ui-xaml/releases/download/v2.8.6/Microsoft.UI.Xaml.2.8.x86.appx' } " ^
  "    default { 'https://github.com/microsoft/microsoft-ui-xaml/releases/download/v2.8.6/Microsoft.UI.Xaml.2.8.x64.appx' } " ^
  "  }; " ^
  "  Write-Host '[*] Fetching latest release metadata from microsoft/winget-cli...'; " ^
  "  $rel = Invoke-RestMethod -Uri 'https://api.github.com/repos/microsoft/winget-cli/releases/latest' -Headers @{'User-Agent'='PowerShell'}; " ^
  "  $bundleAsset = $rel.assets | Where-Object { $_.name -like '*DesktopAppInstaller*8wekyb3d8bbwe.msixbundle' } | Select-Object -First 1; " ^
  "  if (!$bundleAsset) { throw 'Could not locate DesktopAppInstaller msixbundle in latest release.' }; " ^
  "  $bundleUrl = $bundleAsset.browser_download_url; " ^
  "  Write-Host ('[*] Downloading VCLibs (' + $arch + ')...'); " ^
  "  Invoke-WebRequest -Uri $vclibsUrl -OutFile '!TMP_DIR!\\VCLibs.appx' -UseBasicParsing; " ^
  "  Write-Host ('[*] Downloading UI.Xaml 2.8 (' + $arch + ')...'); " ^
  "  Invoke-WebRequest -Uri $uiXamlUrl -OutFile '!TMP_DIR!\\UIXaml.appx' -UseBasicParsing; " ^
  "  Write-Host ('[*] Downloading DesktopAppInstaller msixbundle (' + $bundleAsset.name + ')...'); " ^
  "  Invoke-WebRequest -Uri $bundleUrl -OutFile '!TMP_DIR!\\winget.msixbundle' -UseBasicParsing; " ^
  "  Write-Host '[OK] Download completed successfully.'; " ^
  "  exit 0; " ^
  "} catch { " ^
  "  Write-Host ('[ERR] Failed to download winget prerequisites: ' + $_.Exception.Message); " ^
  "  exit 1; " ^
  "}"

if !errorlevel! neq 0 (
    echo [ERR] Failed to download prerequisites. Aborting installation.
    rd /s /q "!TMP_DIR!" 2>nul
    pause
    exit /b 1
)

echo.
echo [*] Engine 1: Installing via Add-AppxPackage in user profile...
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "try { " ^
  "  Add-AppxPackage -Path '!TMP_DIR!\\VCLibs.appx' -ErrorAction Stop; " ^
  "  Add-AppxPackage -Path '!TMP_DIR!\\UIXaml.appx' -ErrorAction Stop; " ^
  "  Add-AppxPackage -Path '!TMP_DIR!\\winget.msixbundle' -ErrorAction Stop; " ^
  "  Write-Host '[OK] Engine 1 (Add-AppxPackage) completed successfully.'; " ^
  "  exit 0; " ^
  "} catch { " ^
  "  Write-Host ('[WARN] Engine 1 failed: ' + $_.Exception.Message); " ^
  "  exit 1; " ^
  "}"

if !errorlevel! neq 0 (
    echo [*] Engine 2: Invoking DISM Provisioning Fallback...
    net session >nul 2>&1
    if !errorlevel! neq 0 (
        echo [INFO] Requesting Administrator elevation for DISM provisioning...
        powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process cmd -ArgumentList '/c \"\"%~f0\"\"' -Verb RunAs"
        exit /b
    )
    dism.exe /Online /Add-ProvisionedAppxPackage /PackagePath:"!TMP_DIR!\\winget.msixbundle" /DependencyPackagePath:"!TMP_DIR!\\VCLibs.appx" /DependencyPackagePath:"!TMP_DIR!\\UIXaml.appx" /SkipLicense
    powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "Add-AppxPackage -RegisterByFamilyName -MainPackage Microsoft.DesktopAppInstaller_8wekyb3d8bbwe -ErrorAction SilentlyContinue"
)

:VERIFY_WINGET
rd /s /q "!TMP_DIR!" 2>nul

echo.
echo [*] Verifying Windows Package Manager installation...
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "try { " ^
  "  $pkg = Get-AppxPackage Microsoft.DesktopAppInstaller -ErrorAction SilentlyContinue; " ^
  "  if ($pkg) { " ^
  "    Write-Host ('[OK] Microsoft.DesktopAppInstaller AppX Registration: ' + $pkg.PackageFullName); " ^
  "  } else { " ^
  "    Write-Host '[WARN] Microsoft.DesktopAppInstaller package not registered.'; " ^
  "  }; " ^
  "  where.exe winget.exe >$null 2>&1; " ^
  "  if ($LASTEXITCODE -eq 0) { " ^
  "    $ver = winget --version 2>$null; " ^
  "    Write-Host ('[OK] winget client version: ' + $ver); " ^
  "    exit 0; " ^
  "  } else { " ^
  "    Write-Host '[INFO] winget.exe execution alias will be active upon restarting your terminal session.'; " ^
  "    exit 0; " ^
  "  } " ^
  "} catch { " ^
  "  Write-Host ('[ERR] Verification error: ' + $_.Exception.Message); " ^
  "  exit 1; " ^
  "}"

if !errorlevel! equ 0 (
    echo [OK] Windows Package Manager (winget) setup complete.
) else (
    echo [WARN] Verification returned non-zero code. Please check AppX logs.
)

echo.
pause
exit /b !errorlevel!
`);
  }

  generateInstallWTScript() {
    return this.toCrlf(`@echo off
setlocal enabledelayedexpansion
title Windows Terminal Installer
cd /d "%~dp0"

echo ====================================================================
echo   [WIN] Windows Terminal (wt.exe) Automated Installer
echo ====================================================================
echo.

:: 1. Inspection: Check existing Windows Terminal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "try { " ^
  "  $pkg = Get-AppxPackage Microsoft.WindowsTerminal -ErrorAction SilentlyContinue; " ^
  "  if ($pkg) { " ^
  "    Write-Host ('[OK] Detected Windows Terminal package: ' + $pkg.PackageFullName); " ^
  "    exit 0; " ^
  "  } else { exit 1 }; " ^
  "} catch { exit 1 }"

if !errorlevel! equ 0 (
    echo [*] Checking for Windows Terminal updates via winget...
    where winget.exe >nul 2>nul
    if !errorlevel! equ 0 (
        winget upgrade --id Microsoft.WindowsTerminal -e --silent --accept-source-agreements --accept-package-agreements
        if !errorlevel! equ 0 (
            echo [OK] Windows Terminal is up to date!
        ) else (
            echo [INFO] Windows Terminal is already installed on the latest version.
        )
    ) else (
        echo [OK] Windows Terminal is already installed and healthy.
    )
    echo.
    pause
    exit /b 0
)

:: 2. Tier 1: Windows Package Manager (winget)
where winget.exe >nul 2>nul
if !errorlevel! equ 0 (
    echo [OK] Detected winget. Installing Windows Terminal via winget...
    winget install --id Microsoft.WindowsTerminal -e --silent --accept-source-agreements --accept-package-agreements
    if !errorlevel! equ 0 (
        powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
          "$pkg = Get-AppxPackage Microsoft.WindowsTerminal -ErrorAction SilentlyContinue; if ($pkg) { exit 0 } else { exit 1 }"
        if !errorlevel! equ 0 (
            echo [OK] Windows Terminal installed successfully via winget!
            goto :VERIFY_WT
        )
    )
    echo [INFO] Winget installation encountered an issue or package not detected. Falling back to MSIX bundle...
) else (
    echo [INFO] winget not detected. Proceeding to official GitHub MSIX bundle...
)

:: 3. Tier 2: Dynamic Official MSIX Bundle Download & Authenticode Check
for /f "delims=" %%g in ('powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "[System.Guid]::NewGuid().ToString()"') do set UNIQUE_ID=%%g
set TMP_WT=%TEMP%\\ProgrammingRelated\\Installer\\wt_!UNIQUE_ID!
mkdir "!TMP_WT!" 2>nul

echo [*] Querying latest stable Windows Terminal release from microsoft/terminal...
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop'; " ^
  "try { " ^
  "  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; " ^
  "  $rel = Invoke-RestMethod -Uri 'https://api.github.com/repos/microsoft/terminal/releases/latest' -Headers @{'User-Agent'='PowerShell'}; " ^
  "  $asset = $rel.assets | Where-Object { $_.name -like 'Microsoft.WindowsTerminal_*_8wekyb3d8bbwe.msixbundle' } | Select-Object -First 1; " ^
  "  if (!$asset) { throw 'Could not locate versioned msixbundle asset in latest release.' }; " ^
  "  Write-Host ('[*] Downloading stable bundle: ' + $asset.name + ' (' + [math]::Round($asset.size/1MB,2) + ' MB)...'); " ^
  "  Invoke-WebRequest -Uri $asset.browser_download_url -OutFile '!TMP_WT!\\WindowsTerminal.msixbundle' -UseBasicParsing; " ^
  "  Write-Host '[*] Verifying Authenticode signature...'; " ^
  "  $sig = Get-AuthenticodeSignature -FilePath '!TMP_WT!\\WindowsTerminal.msixbundle'; " ^
  "  if ($sig.Status -ne 'Valid') { throw ('Authenticode signature status is: ' + $sig.Status) }; " ^
  "  if ($sig.SignerCertificate.Subject -notmatch 'Microsoft') { throw ('Unexpected signer certificate: ' + $sig.SignerCertificate.Subject) }; " ^
  "  Write-Host ('[OK] Authenticode signature verified (' + $sig.SignerCertificate.Subject + ')'); " ^
  "  Write-Host '[*] Installing package via Add-AppxPackage...'; " ^
  "  Add-AppxPackage -Path '!TMP_WT!\\WindowsTerminal.msixbundle' -ErrorAction Stop; " ^
  "  Write-Host '[OK] Add-AppxPackage completed successfully.'; " ^
  "  exit 0; " ^
  "} catch { " ^
  "  Write-Host ('[ERR] ' + $_.Exception.Message); " ^
  "  exit 1; " ^
  "}"

:VERIFY_WT
rd /s /q "!TMP_WT!" 2>nul

echo.
echo [*] Verifying Windows Terminal installation...
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "try { " ^
  "  $pkg = Get-AppxPackage Microsoft.WindowsTerminal -ErrorAction SilentlyContinue; " ^
  "  if ($pkg) { " ^
  "    Write-Host ('[OK] Windows Terminal verified: ' + $pkg.PackageFullName); " ^
  "    where.exe wt.exe >$null 2>&1; " ^
  "    if ($LASTEXITCODE -eq 0) { " ^
  "      Write-Host '[OK] Execution alias wt.exe is available in PATH.'; " ^
  "    } else { " ^
  "      Write-Host '[INFO] Execution alias wt.exe will be available upon terminal restart.'; " ^
  "    }; " ^
  "    exit 0; " ^
  "  } else { " ^
  "    Write-Host '[ERR] Windows Terminal package not found after installation.'; " ^
  "    exit 1; " ^
  "  } " ^
  "} catch { " ^
  "  Write-Host ('[ERR] ' + $_.Exception.Message); " ^
  "  exit 1; " ^
  "}"

if !errorlevel! equ 0 (
    echo [OK] Windows Terminal is ready to use!
) else (
    echo [ERR] Windows Terminal installation failed.
)

echo.
pause
exit /b !errorlevel!
`);
  }

  generateInstallPwshScript() {
    return this.toCrlf(`@echo off
setlocal enabledelayedexpansion
title Modern PowerShell 7 (pwsh.exe) Installer & Upgrader
cd /d "%~dp0"

echo ====================================================================
echo   [WIN] Modern PowerShell 7 (pwsh.exe) Automated Engine
echo ====================================================================
echo.

:: 1. Architecture Detection (Native OS Architecture)
for /f "delims=" %%a in ('powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "if ([System.Environment]::Is64BitOperatingSystem) { if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' } } else { 'x86' }"') do set ARCH=%%a
echo [INFO] Detected Architecture: %ARCH%

:: 2. Version Inspection & Upgrade Check
where pwsh.exe >nul 2>nul
if !errorlevel! equ 0 (
    powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
      "try { " ^
      "  $v = pwsh.exe -NoLogo -NoProfile -Command '$PSVersionTable.PSVersion.ToString()'; " ^
      "  Write-Host ('[OK] Detected existing PowerShell 7: v' + $v); " ^
      "} catch {}"
    echo [*] Checking for updates via winget...
    where winget.exe >nul 2>nul
    if !errorlevel! equ 0 (
        winget upgrade --id Microsoft.PowerShell -e --silent --accept-source-agreements --accept-package-agreements
        if !errorlevel! equ 0 (
            echo [OK] PowerShell 7 updated or already on latest release!
        ) else (
            echo [INFO] Winget upgrade check completed.
        )
        echo.
        pause
        exit /b 0
    )
)

:: 3. Multi-Tier Deployment
for /f "delims=" %%g in ('powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "[System.Guid]::NewGuid().ToString()"') do set UNIQUE_ID=%%g
set TMP_PWSH=%TEMP%\\ProgrammingRelated\\Installer\\pwsh_!UNIQUE_ID!
mkdir "!TMP_PWSH!" 2>nul

echo [*] Tier 1: Attempting installation via winget...
where winget.exe >nul 2>nul
if !errorlevel! equ 0 (
    winget install --id Microsoft.PowerShell -e --silent --accept-source-agreements --accept-package-agreements
    if !errorlevel! equ 0 (
        where pwsh.exe >nul 2>nul
        if !errorlevel! equ 0 goto :VERIFY_PWSH
    )
    echo [WARN] Winget installation returned non-zero code. Trying Tier 2 (MSI)...
) else (
    echo [INFO] winget not detected. Proceeding to Tier 2 (MSI)...
)

echo.
echo [*] Tier 2: Resolving official PowerShell 7 release and SHA-256 hashes...
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop'; " ^
  "try { " ^
  "  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; " ^
  "  $rel = Invoke-RestMethod -Uri 'https://api.github.com/repos/PowerShell/PowerShell/releases/latest' -Headers @{'User-Agent'='PowerShell'}; " ^
  "  $tag = $rel.tag_name; " ^
  "  Write-Host ('[INFO] Latest Stable Release: ' + $tag); " ^
  "  $msiAsset = $rel.assets | Where-Object { $_.name -like ('*' + $tag.TrimStart('v') + '-win-%ARCH%.msi') } | Select-Object -First 1; " ^
  "  if (!$msiAsset) { $msiAsset = $rel.assets | Where-Object { $_.name -like '*win-%ARCH%.msi' } | Select-Object -First 1 }; " ^
  "  $hashAsset = $rel.assets | Where-Object { $_.name -eq 'hashes.sha256' } | Select-Object -First 1; " ^
  "  if (!$msiAsset -or !$hashAsset) { throw 'Could not locate MSI or hashes.sha256 asset.' }; " ^
  "  Write-Host ('[*] Downloading ' + $msiAsset.name + '...'); " ^
  "  Invoke-WebRequest -Uri $msiAsset.browser_download_url -OutFile '!TMP_PWSH!\\pwsh.msi' -UseBasicParsing; " ^
  "  Invoke-WebRequest -Uri $hashAsset.browser_download_url -OutFile '!TMP_PWSH!\\hashes.sha256' -UseBasicParsing; " ^
  "  Write-Host '[*] Verifying SHA-256 hash against official manifest...'; " ^
  "  $expectedHash = $null; " ^
  "  $hashLines = Get-Content '!TMP_PWSH!\\hashes.sha256'; " ^
  "  foreach ($line in $hashLines) { " ^
  "    if ($line -match $msiAsset.name) { " ^
  "      $expectedHash = ($line.Trim() -split '\\s+')[0]; " ^
  "      break; " ^
  "    } " ^
  "  }; " ^
  "  if (!$expectedHash) { throw 'Could not find checksum in hashes.sha256 for ' + $msiAsset.name }; " ^
  "  $actualHash = (Get-FileHash -Path '!TMP_PWSH!\\pwsh.msi' -Algorithm SHA256).Hash; " ^
  "  if ($actualHash.ToLower() -ne $expectedHash.ToLower()) { " ^
  "    throw ('SHA-256 mismatch! Expected: ' + $expectedHash + ', Actual: ' + $actualHash); " ^
  "  }; " ^
  "  Write-Host ('[OK] SHA-256 Verified: ' + $actualHash); " ^
  "  Write-Host '[*] Verifying Authenticode signature...'; " ^
  "  $sig = Get-AuthenticodeSignature -FilePath '!TMP_PWSH!\\pwsh.msi'; " ^
  "  if ($sig.Status -ne 'Valid') { throw ('Invalid Authenticode signature: ' + $sig.Status) }; " ^
  "  if ($sig.SignerCertificate.Subject -notmatch 'Microsoft') { throw ('Unexpected publisher: ' + $sig.SignerCertificate.Subject) }; " ^
  "  Write-Host ('[OK] Authenticode signature verified (' + $sig.SignerCertificate.Subject + ')'); " ^
  "  exit 0; " ^
  "} catch { " ^
  "  Write-Host ('[WARN] MSI resolution/verification failed: ' + $_.Exception.Message); " ^
  "  exit 1; " ^
  "}"

if !errorlevel! equ 0 (
    echo [*] Installing PowerShell 7 silently with Explorer context menus...
    net session >nul 2>&1
    if !errorlevel! neq 0 (
        echo [INFO] Requesting Administrator elevation for MSI installation...
        powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process msiexec.exe -ArgumentList '/i \"!TMP_PWSH!\\pwsh.msi\" /qn /norestart ADD_EXPLORER_CONTEXT_MENU_OPENPOWERSHELL=1 REGISTER_MANIFEST=1' -Verb RunAs -Wait"
    ) else (
        msiexec.exe /i "!TMP_PWSH!\\pwsh.msi" /qn /norestart ADD_EXPLORER_CONTEXT_MENU_OPENPOWERSHELL=1 REGISTER_MANIFEST=1
    )
    if !errorlevel! equ 0 goto :VERIFY_PWSH
    if !errorlevel! equ 3010 goto :VERIFY_PWSH
    echo [WARN] MSI installation returned code !errorlevel!. Proceeding to Tier 3 (Portable ZIP)...
)

echo.
echo [*] Tier 3: Portable ZIP fallback extraction...
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop'; " ^
  "try { " ^
  "  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; " ^
  "  $targetDir = Join-Path $env:LOCALAPPDATA 'Programs\\PowerShell\\7'; " ^
  "  if (!(Test-Path $targetDir)) { New-Item -ItemType Directory -Path $targetDir -Force | Out-Null }; " ^
  "  $rel = Invoke-RestMethod -Uri 'https://api.github.com/repos/PowerShell/PowerShell/releases/latest' -Headers @{'User-Agent'='PowerShell'}; " ^
  "  $zipAsset = $rel.assets | Where-Object { $_.name -like '*win-%ARCH%.zip' } | Select-Object -First 1; " ^
  "  if (!$zipAsset) { throw 'Could not locate ZIP asset.' }; " ^
  "  $zipPath = '!TMP_PWSH!\\pwsh.zip'; " ^
  "  Write-Host ('[*] Downloading Portable ZIP: ' + $zipAsset.name + '...'); " ^
  "  Invoke-WebRequest -Uri $zipAsset.browser_download_url -OutFile $zipPath -UseBasicParsing; " ^
  "  $hashAsset = $rel.assets | Where-Object { $_.name -eq 'hashes.sha256' } | Select-Object -First 1; " ^
  "  if ($hashAsset) { " ^
  "    Invoke-WebRequest -Uri $hashAsset.browser_download_url -OutFile '!TMP_PWSH!\\hashes_zip.sha256' -UseBasicParsing; " ^
  "    $lines = Get-Content '!TMP_PWSH!\\hashes_zip.sha256'; " ^
  "    $expHash = $null; " ^
  "    foreach ($l in $lines) { if ($l -match $zipAsset.name) { $expHash = ($l.Trim() -split '\\s+')[0]; break } }; " ^
  "    if ($expHash) { " ^
  "      $actHash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash; " ^
  "      if ($actHash.ToLower() -ne $expHash.ToLower()) { throw 'ZIP SHA-256 verification failed.' }; " ^
  "      Write-Host ('[OK] ZIP SHA-256 Verified: ' + $actHash); " ^
  "    } " ^
  "  }; " ^
  "  Write-Host ('[*] Extracting archive to ' + $targetDir + '...'); " ^
  "  Expand-Archive -Path $zipPath -DestinationPath $targetDir -Force; " ^
  "  $pwshExe = Join-Path $targetDir 'pwsh.exe'; " ^
  "  if (!(Test-Path $pwshExe)) { throw 'pwsh.exe not found after extraction.' }; " ^
  "  Write-Host '[*] Registering User PATH environment variable...'; " ^
  "  $userPath = [Environment]::GetEnvironmentVariable('Path', [EnvironmentVariableTarget]::User); " ^
  "  if ($userPath -notlike ('*' + $targetDir + '*')) { " ^
  "    [Environment]::SetEnvironmentVariable('Path', $userPath.TrimEnd(';') + ';' + $targetDir, [EnvironmentVariableTarget]::User); " ^
  "  }; " ^
  "  $env:Path = $targetDir + ';' + $env:Path; " ^
  "  Write-Host '[OK] Portable PowerShell 7 configured successfully.'; " ^
  "  exit 0; " ^
  "} catch { " ^
  "  Write-Host ('[ERR] Portable ZIP installation failed: ' + $_.Exception.Message); " ^
  "  exit 1; " ^
  "}"

:VERIFY_PWSH
rd /s /q "!TMP_PWSH!" 2>nul

echo.
echo [*] Verifying PowerShell 7 installation...
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "try { " ^
  "  $targetDir = Join-Path $env:LOCALAPPDATA 'Programs\\PowerShell\\7'; " ^
  "  if (Test-Path (Join-Path $targetDir 'pwsh.exe')) { $env:Path = $targetDir + ';' + $env:Path }; " ^
  "  where.exe pwsh.exe >$null 2>&1; " ^
  "  if ($LASTEXITCODE -eq 0) { " ^
  "    $v = pwsh.exe -NoLogo -NoProfile -Command '$PSVersionTable.PSVersion.ToString()'; " ^
  "    $arch = pwsh.exe -NoLogo -NoProfile -Command '$PSVersionTable.Platform + " " + [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture'; " ^
  "    Write-Host ('[OK] PowerShell 7 verified: v' + $v + ' (' + $arch + ')'); " ^
  "    Write-Host ('[OK] Executable: ' + (where.exe pwsh.exe | Select-Object -First 1)); " ^
  "    exit 0; " ^
  "  } else { " ^
  "    Write-Host '[WARN] pwsh.exe installed but not yet discoverable in current PATH. A restart may be needed.'; " ^
  "    exit 0; " ^
  "  } " ^
  "} catch { " ^
  "  Write-Host ('[ERR] Verification error: ' + $_.Exception.Message); " ^
  "  exit 1; " ^
  "}"

if !errorlevel! equ 0 (
    echo [OK] PowerShell 7 installation completed successfully!
) else (
    echo [ERR] Verification failed.
)

echo.
pause
exit /b !errorlevel!
`);
  }

  /**
   * Initiates public Windows launcher ZIP package download from Google Drive
   * Uses a temporary target="_blank" anchor without cross-origin fetch/Blob conversion
   */
  triggerWindowsLauncherZipDownload() {
    try {
      const a = document.createElement("a");
      a.href = WINDOWS_LAUNCHER_GDRIVE_ASSET.directDownloadUrl;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        if (a.parentNode) {
          document.body.removeChild(a);
        }
      }, 500);
    } catch (err) {
      this.appendRaw(`[ERR] Failed to trigger Windows launcher download: ${err.message}\n\n`);
    }
  }

  triggerWindowsLauncherDownload() {
    const bat = this.generateWindowsLauncherScript();
    this.triggerScriptDownload("launch-terminal.bat", bat, "application/x-bat;charset=utf-8");
  }

  triggerUbuntuLauncherDownload() {
    const sh = this.generateUbuntuLauncherScript();
    this.triggerScriptDownload("launch-terminal-ubuntu.sh", sh, "application/x-sh;charset=utf-8");
  }

  triggerLinuxLauncherDownload() {
    const sh = this.generateLinuxLauncherScript();
    this.triggerScriptDownload("launch-terminal-linux.sh", sh, "application/x-sh;charset=utf-8");
  }

  triggerInstallCiscoPktDownload() {
    const bat = this.generateInstallCiscoPktScript();
    this.triggerScriptDownload("install-cisco-pkt.bat", bat, "application/x-bat;charset=utf-8");
  }

  triggerInstallWingetDownload() {
    const bat = this.generateInstallWingetScript();
    this.triggerScriptDownload("install-winget.bat", bat, "application/x-bat;charset=utf-8");
  }

  triggerInstallWTDownload() {
    const bat = this.generateInstallWTScript();
    this.triggerScriptDownload("install-wt.bat", bat, "application/x-bat;charset=utf-8");
  }

  triggerInstallPwshDownload() {
    const bat = this.generateInstallPwshScript();
    this.triggerScriptDownload("install-pwsh.bat", bat, "application/x-bat;charset=utf-8");
  }

  triggerLocalLauncherDownload() {
    this.triggerWindowsLauncherDownload();
  }

  downloadBatchLauncher() {
    this.triggerWindowsLauncherDownload();
  }

  /**
   * Main command dispatcher
   */
  async handleCommand(cmd) {
    if (this.mode !== "INPUT" || this._logoutInProgress || this.isInputDisabled) {
      return;
    }
    const raw = cmd.toLowerCase().trim();
    
    // Print executed prompt line to history
    this.appendRaw(`${this.getPromptPrefix()}${cmd}\n`);

    // Verify 3-hour session validity before executing any command
    const activeSession = getCurrentSession();
    if (!activeSession) {
      await this.logout("Session expired after 3 hours. Please sign in again.");
      return;
    }

    // Sign out command
    if (raw === "/logout") {
      await this.logout("You have successfully signed out.");
      return;
    }

    // Signed-in password change (/reset-password and /pass-reset alias)
    if (raw === "/reset-password" || raw === "/pass-reset") {
      let auth = null;
      try {
        auth = getFirebaseAuth();
      } catch (err) {
        this.appendRaw(`[ERR] Cannot change password: ${(err && err.message) || "Authentication unavailable."}\n\n`);
        this.input.value = "";
        this.updateCaret();
        this.scrollBottom();
        return;
      }
      if (!auth || !auth.currentUser || !(this.currentProfileId || this.currentUser)) {
        this.appendRaw("[ERR] Cannot change password: No active authenticated session.\n\n");
        this.input.value = "";
        this.updateCaret();
        this.scrollBottom();
        return;
      }
      this.mode = "PASS_RESET";
      this.passResetState = "PASS_RESET_CURRENT";
      this.tempCurrentPassword = null;
      this.tempNewPassword = null;
      this.isMaskedInput = true;
      this.rawPasswordBuffer = "";
      this.renderPrompt("Current Password: ");
      this.input.value = "";
      this.updateCaret();
      this.scrollBottom();
      return;
    }

    // 1. Clear / Cls (Complete viewport scroll bug resolution)
    if (raw === "/clear" || raw === "/cls" || raw === "clear" || raw === "cls") {
      this.clearScreen();
      return;
    } 
    
    // 2. Built-in Administrative & Security Commands
    if (raw === "/users") {
      if (this.currentRole !== "ADMIN") {
        this.appendRaw("[!] Access denied: Administrative privileges required.\n\n");
      } else {
        await this.renderUsersTable();
      }
      this.input.value = "";
      this.updateCaret();
      this.scrollBottom();
      return;
    } else if (raw.startsWith("/reset-user-pwd")) {
      if (this.currentRole !== "ADMIN") {
        this.appendRaw("[!] Access denied: Administrative privileges required.\n\n");
      } else {
        const parts = cmd.trim().split(/\s+/);
        if (parts.length < 2 || !parts[1].trim()) {
          this.appendRaw("Usage: /reset-user-pwd <username>\nExample: /reset-user-pwd sample-user\n\n");
        } else {
          const target = parts[1].trim();
          if (!isValidUsernameFormat(target)) {
            this.appendRaw("[ERR] Invalid username format. Use 1-64 characters: letters, numbers, '-' or '_'.\n\n");
          } else if (normalizeUsername(target) === normalizeUsername(this.currentUser)) {
            this.appendRaw("[!] Use /reset-password to change your own signed-in password.\n\n");
          } else {
            const res = await adminResetUserPassword(target);
            if (res && res.success) {
              try {
                await removeUserPresenceTree(res.profileId);
              } catch (e) {}
              this.appendRaw(
                `[OK] Reset password for '${res.username}' (role: ${res.role}, authVersion: ${res.authVersion}, mustChangePassword: true).\n` +
                `[KEY] New one-time temporary password (share privately, shown once): ${res.tempPassword}\n` +
                `[i] Active sessions for '${res.username}' have been invalidated immediately; user must set a personal password on next login.\n\n`
              );
            } else {
              this.appendRaw(`[ERR] Failed to reset password for '${target}': ${(res && res.error) || 'Unknown error'}\n\n`);
            }
          }
        }
      }
      this.input.value = "";
      this.updateCaret();
      this.scrollBottom();
      return;
    } else if (raw.startsWith("/add-user")) {
      if (this.currentRole !== "ADMIN") {
        this.appendRaw("[!] Access denied: Administrative privileges required.\n\n");
      } else {
        const parts = cmd.trim().split(/\s+/);
        if (parts.length < 2 || !parts[1].trim()) {
          this.appendRaw("Usage: /add-user <username> [USER|ADMIN]\nExample: /add-user sample-user USER\n\n");
        } else {
          const target = parts[1].trim();
          const roleArg = parts[2] ? parts[2].trim().toUpperCase() : "USER";
          if (!isValidUsernameFormat(target)) {
            this.appendRaw("[ERR] Invalid username format. Use 1-64 characters: letters, numbers, '-' or '_'.\n\n");
          } else if (!VALID_ROLES.has(roleArg)) {
            this.appendRaw("[ERR] Invalid role. Specify USER or ADMIN.\n\n");
          } else {
            const res = await adminAddUser(target, roleArg);
            if (res && res.success) {
              this.appendRaw(
                `[OK] Provisioned '/accounts/${res.profileId}' for '${res.username}' (role: ${res.role}, mustChangePassword: true).\n` +
                `[KEY] One-time temporary password (share privately, shown once): ${res.tempPassword}\n` +
                `[i] Share privately with '${res.username}'. They will be forced to set a personal password on first sign-in.\n\n`
              );
            } else {
              this.appendRaw(`[ERR] Failed to provision '${target}': ${(res && res.error) || 'Database rejected write.'}\n\n`);
            }
          }
        }
      }
      this.input.value = "";
      this.updateCaret();
      this.scrollBottom();
      return;
    } else if (raw.startsWith("/remove-user")) {
      if (this.currentRole !== "ADMIN") {
        this.appendRaw("[!] Access denied: Administrative privileges required.\n\n");
      } else {
        const parts = cmd.trim().split(/\s+/);
        if (parts.length < 2 || !parts[1].trim()) {
          this.appendRaw("Usage: /remove-user <username>\nExample: /remove-user sample-user\n\n");
        } else {
          const target = parts[1].trim();
          const myProfileId = this.currentProfileId || (this.currentUser ? usernameToProfileId(this.currentUser) : null);
          if (normalizeUsername(target) === normalizeUsername(this.currentUser)) {
            this.appendRaw("[!] Refusing to remove your own currently signed-in ADMIN account from the terminal.\n\n");
          } else if (!isValidUsernameFormat(target)) {
            this.appendRaw("[ERR] Invalid username format. Use 1-64 characters: letters, numbers, '-' or '_'.\n\n");
          } else {
            const remRes = await adminRemoveUser(target, myProfileId);
            if (!remRes || !remRes.success) {
              this.appendRaw(`[ERR] Failed to remove '${target}': ${(remRes && remRes.error) || 'Account not found or write failed.'}\n\n`);
            } else {
              const presRes = await removeUserPresenceTree(remRes.profileId);
              if (presRes && presRes.success) {
                this.appendRaw(
                  `[OK] Removed '/accounts/${remRes.profileId}' and '/usernameMap/${normalizeUsername(target)}' for '${remRes.username}'.\n` +
                  `[OK] Removed RTDB presence records under /presence/${remRes.profileId}.\n\n`
                );
              } else {
                this.appendRaw(
                  `[OK] Removed '/accounts/${remRes.profileId}' and '/usernameMap/${normalizeUsername(target)}' for '${remRes.username}'.\n` +
                  `[WARN] Presence cleanup incomplete under /presence/${remRes.profileId} (${(presRes && presRes.error) || 'unknown error'}).\n\n`
                );
              }
            }
          }
        }
      }
      this.input.value = "";
      this.updateCaret();
      this.scrollBottom();
      return;
    } else if (raw === "/sessions") {
      await this.renderSessionsTable();
      this.input.value = "";
      this.updateCaret();
      this.scrollBottom();
      return;
    } else if (raw.startsWith("/terminate-user")) {
      if (this.currentRole !== "ADMIN") {
        this.appendRaw("[!] Access denied: Administrative privileges required.\n\n");
      } else {
        const parts = cmd.trim().split(/\s+/);
        if (parts.length < 2 || !parts[1].trim()) {
          this.appendRaw("Usage: /terminate-user <username>\nExample: /terminate-user sample-user\n\n");
        } else {
          const target = parts[1].trim();
          const profilesRes = await fetchAllUserProfiles();
          const profilesMap = (profilesRes && profilesRes.success) ? profilesRes.profiles : {};
          let targetIds = [];
          for (const [profileKey, prof] of Object.entries(profilesMap || {})) {
            if (prof && typeof prof.username === "string" && normalizeUsername(prof.username) === normalizeUsername(target)) {
              targetIds.push(profileKey);
            }
          }

          if (targetIds.length > 0) {
            let count = 0;
            let errMsg = null;
            for (const pId of targetIds) {
              const r = await terminateAllSessionsForUid(pId);
              if (!r.success) errMsg = r.error;
              else count += r.terminatedCount;
            }
            if (errMsg) {
              this.appendRaw(`[ERR] Failed to terminate sessions for '${target}': ${errMsg}\n\n`);
            } else {
              this.appendRaw(`[OK] Marked ${count} active session(s) as terminated for '${target}'.\n\n`);
            }
          } else {
            const res = await terminateAllSessionsForUser(target, profilesMap);
            if (res && res.success) {
              this.appendRaw(`[OK] Marked ${res.terminatedCount} active session(s) as terminated for '${target}'.\n\n`);
            } else {
              this.appendRaw(`[ERR] Failed to terminate sessions for '${target}': ${(res && res.error) || 'User not found'}\n\n`);
            }
          }
        }
      }
      this.input.value = "";
      this.updateCaret();
      this.scrollBottom();
      return;
    } else if (raw.startsWith("/terminate")) {
      const parts = cmd.trim().split(/\s+/);
      if (parts.length < 2 || !parts[1].trim()) {
        this.appendRaw("Usage: /terminate <sessionId>\n\n");
      } else {
        const target = parts[1].trim();
        const myProfileId = this.currentProfileId || (this.currentUser ? usernameToProfileId(this.currentUser) : this.currentUid);
        try {
          if (this.currentRole !== "ADMIN") {
            const resolved = await resolveSessionTarget(target, "USER", myProfileId);
            if (!resolved || (resolved.profileId !== myProfileId && resolved.uid !== myProfileId)) {
              this.appendRaw(`[!] Access denied: Ordinary users may terminate only their own active sessions.\n\n`);
              this.input.value = "";
              this.updateCaret();
              this.scrollBottom();
              return;
            }
            const ownRes = await terminateSession(resolved.sessionId, myProfileId);
            if (ownRes && ownRes.success) {
              this.appendRaw(`[OK] Your session '${resolved.sessionId}' marked terminated.\n\n`);
            } else {
              this.appendRaw(`[WARN] Failed to terminate session '${target}': ${(ownRes && ownRes.error) || 'Unknown error'}.\n\n`);
            }
          } else {
            const termRes = await terminateSession(target);
            if (termRes && termRes.success) {
              this.appendRaw(`[OK] Session '${termRes.sessionId || target}' marked terminated.\n\n`);
            } else {
              const reason = (termRes && termRes.error) ? ` (${termRes.error})` : "";
              this.appendRaw(`[WARN] Failed to terminate session '${target}'${reason}.\n\n`);
            }
          }
        } catch (err) {
          this.appendRaw(`[ERR] Failed to terminate session '${target}': ${err.message}\n\n`);
        }
      }
      this.input.value = "";
      this.updateCaret();
      this.scrollBottom();
      return;
    }

    // 3. Built-in Slash Commands
    if (raw === "/mount" || raw === "/mount-vfs") {
      await this.executeMount();
      return;
    } else if (raw === "/unmount" || raw === "/unmount-vfs") {
      await this.executeUnmount();
      return;
    } else if (raw === "/re-fetch") {
      await this.executeRefetch();
    } else if (raw === "/cache") {
      this.renderCacheStatus();
    } else if (raw === "/help" || raw === "help") {
      this.renderHelp();
    } else if (raw.startsWith("/set-user")) {
      const parts = cmd.split(/\s+/);
      if (parts.length < 2 || !parts[1].trim()) {
        this.appendRaw("Usage: /set-user <username>\nExample: /set-user RAJ\n\n");
      } else {
        const newUser = parts.slice(1).join(" ").trim();
        localStorage.setItem("pwsh_terminal_username", newUser);
        this.userOrDevice = newUser;
        this.updatePromptDisplay();
        this.appendRaw(`[OK] Prompt username updated to: ${newUser}\nActive prompt path: ${this.getPromptPath()}\n\n`);
      }
    } else if (raw.startsWith("/set-drive")) {
      const parts = cmd.split(/\s+/);
      if (parts.length < 2 || !parts[1].trim()) {
        this.appendRaw("Usage: /set-drive <letter>\nExample: /set-drive C\n\n");
      } else {
        const driveLetter = parts[1].trim().replace(/[:\/\\]/g, "").toUpperCase();
        if (/^[A-Z]$/.test(driveLetter)) {
          localStorage.setItem("pwsh_terminal_drive", driveLetter);
          this.drive = driveLetter;
          this.updatePromptDisplay();
          this.appendRaw(`[OK] Prompt drive updated to: ${driveLetter}:\nActive prompt path: ${this.getPromptPath()}\n\n`);
        } else {
          this.appendRaw("[!] Invalid drive letter. Specify a single letter (e.g. C, D, E).\n\n");
        }
      }
    } else if (raw === "/reset-prompt") {
      const newDeviceId = generateDesktopId();
      localStorage.setItem("pwsh_terminal_device_id", newDeviceId);
      localStorage.removeItem("pwsh_terminal_username");
      localStorage.setItem("pwsh_terminal_drive", "D");
      this.drive = "D";
      this.userOrDevice = newDeviceId;
      this.updatePromptDisplay();
      this.appendRaw(
        `[OK] Prompt reset to newly generated device identifier: ${newDeviceId} (Drive D:)\n` +
        `Active prompt path: ${this.getPromptPath()}\n\n`
      );
    } else if (raw === "/serve") {
      this.promptServeOSAction();
      return;
    } else if (raw === "/install-cisco-pkt-compatible") {
      this.promptCiscoPktCompatibleSource();
      return;
    } else if (raw === "/install-cisco-pkt") {
      this.triggerInstallCiscoPktDownload();
      this.appendRaw(
        `[OK] Installer script generated.\n` +
        `[INFO] Installer download requested for 'install-cisco-pkt.bat'.\n` +
        `[INFO] Check your browser's Downloads folder.\n` +
        `[INFO] Review the installer and execute it manually on Windows.\n\n`
      );
    } else if (raw === "/install-winget") {
      this.triggerInstallWingetDownload();
      this.appendRaw(
        `[OK] Installer script generated.\n` +
        `[INFO] Installer download requested for 'install-winget.bat'.\n` +
        `[INFO] Check your browser's Downloads folder.\n` +
        `[INFO] Review the installer and execute it manually on Windows.\n\n`
      );
    } else if (raw === "/install-wt") {
      this.triggerInstallWTDownload();
      this.appendRaw(
        `[OK] Installer script generated.\n` +
        `[INFO] Installer download requested for 'install-wt.bat'.\n` +
        `[INFO] Check your browser's Downloads folder.\n` +
        `[INFO] Review the installer and execute it manually on Windows.\n\n`
      );
    } else if (raw === "/install-pwsh") {
      this.triggerInstallPwshDownload();
      this.appendRaw(
        `[OK] Installer script generated.\n` +
        `[INFO] Installer download requested for 'install-pwsh.bat'.\n` +
        `[INFO] Check your browser's Downloads folder.\n` +
        `[INFO] Review the installer and execute it manually on Windows.\n\n`
      );
    } 
    // 3. Standard PowerShell native cmdlets & utilities
    else if (/^(cd|chdir|set-location)(?:\s+|$)/i.test(cmd.trim())) {
      const match = cmd.trim().match(/^(cd|chdir|set-location)(?:\s+(.*))?$/i);
      const target = match && match[2] ? match[2].trim() : "";
      this.executeCd(target);
    } else if (/^(ls|dir|get-childitem)(?:\s+|$)/i.test(cmd.trim())) {
      const match = cmd.trim().match(/^(ls|dir|get-childitem)(?:\s+(.*))?$/i);
      const targetFolder = match && match[2] ? match[2].trim() : "";
      this.renderDirectoryListing(targetFolder);
    } else if (/^(pwd|get-location)$/i.test(cmd.trim())) {
      this.executePwd();
    } else if (/^(cat|type|get-content)(?:\s+|$)/i.test(cmd.trim())) {
      const match = cmd.trim().match(/^(cat|type|get-content)(?:\s+(.*))?$/i);
      const target = match && match[2] ? match[2].trim() : "";
      await this.executeCat(target);
    } else if (raw === "repo" || raw === "info" || raw === "status") {
      this.renderRepoInfo();
    } else if (cmd.startsWith("@")) {
      const q = cmd.slice(1).trim().toLowerCase();
      this.currentQuery = q;
      const match = this.items.find(f => f.path.toLowerCase().includes(q));
      if (match) {
        this.selectedItem = match;
        this.promptItemAction(match);
      } else {
        this.appendRaw(`No repository files found matching '@${q}'.\n\n`);
      }
    } else if (cmd.startsWith("$")) {
      const q = cmd.slice(1).trim();
      this.grepPendingQuery = q;
      if (window.__localVfsHandle) {
        if (!q) {
          this.appendRaw("Usage: $ <search_pattern> (e.g. $ dijkstra)\n\n");
        } else {
          await this.runGrepSearch(q);
        }
      } else {
        this.showGrepWarning(q);
      }
    } else if (cmd.length > 0) {
      this.appendRaw(
        `${cmd} : The term '${cmd}' is not recognized as the name of a cmdlet, function, script file, or operable program.\n` +
        `Type @<keyword> to search repository files, or /help for guidance.\n\n`
      );
    }

    this.input.value = "";
    this.updateCaret();
    this.scrollBottom();
  }

  /**
   * Mount / unmount local repository folder and refetch action respecting 6x quota
   */
  async executeMount() {
    if (window.__localVfsHandle) {
      this.printInfo("[INFO] Local VFS is already mounted.");
      const repoName = window.__localVfsHandle.name || "Programming-Related";
      this.printLine(`Active mount folder: ${repoName}`);
      this.printLine("In-file content search ($) is ready to use.");
      this.resetPrompt();
      return;
    }

    this.appendRaw("[*] Opening directory picker to mount local repository...\n");
    try {
      const res = await (window.localVfs && window.localVfs.mountLocalDirectory
        ? window.localVfs.mountLocalDirectory()
        : mountLocalDirectory());
      this.printSuccess(`[OK] Successfully mounted local repository: ${res.repository}`);
      if (res.persisted) {
        this.printLine("Persistence: Saved to browser storage (will restore across reloads).");
      } else {
        this.printLine("Persistence: Current session only (not saved to persistent storage).");
      }
      this.printLine("In-file content search ($) is now active for local files.");
    } catch (err) {
      if (err.name === "AbortError") {
        this.printInfo("[INFO] Directory selection cancelled by user.");
      } else {
        this.printWarning(`[!] Failed to mount directory: ${err.message}`);
      }
    }
    this.resetPrompt();
  }

  async executeUnmount() {
    const result = await (window.localVfs && window.localVfs.unmountLocalDirectory
      ? window.localVfs.unmountLocalDirectory()
      : unmountLocalDirectory());

    if (result.success) {
      this.printSuccess(`[OK] ${result.message}`);
      this.printLine("In-file content search ($) will now prompt to attach a folder or clone.");
    } else {
      this.printWarning(`[!] ${result.message}`);
    }
    this.closeGrepResults();
    this.hideGrepWarning();
    this.resetPrompt();
  }

  async executeRefetch() {
    this.appendRaw("[*] Contacting GitHub API to refetch repository tree...\n");
    try {
      const res = await refetchRepositoryIndex();
      this.items = res.items;
      this.indexer.files = this.items;
      this.fileMap = new Map();
      this.items.forEach(i => this.fileMap.set(i.path, i));

      this.updateStatus();
      const storageNotice = res.storage === "localStorage"
        ? "[i] Cache updated in localStorage (24-hour TTL active)."
        : res.storage === "sessionStorage"
        ? "[i] Cache saved in sessionStorage fallback (24-hour TTL active)."
        : "[!] Web storage quota exceeded. Operating with in-memory tree for this session.";

      this.appendRaw(
        `[OK] Refetch successful! Indexed ${res.items.length.toLocaleString()} items from GitHub.\n` +
        `[i] Tab session refetches used: ${res.refetchesUsed}/6 (Remaining in this tab session: ${res.remainingQuota})\n` +
        `${storageNotice}\n\n`
      );
    } catch (err) {
      this.appendRaw(`[!] ${err.message}\n\n`);
    }
  }

  async renderUsersTable() {
    const profRes = await fetchAllUserProfiles();
    if (!profRes || !profRes.success) {
      this.appendRaw(`[ERR] Unable to retrieve user profiles: ${(profRes && profRes.error) || 'Access denied or offline'}\n\n`);
      return;
    }

    const profiles = profRes.profiles || {};
    setCachedUserProfiles(profiles);

    const myProfileId = this.currentProfileId || (this.currentUser ? usernameToProfileId(this.currentUser) : this.currentUid);
    const visRes = await fetchVisibleSessions(myProfileId, "ADMIN");
    const presenceMap = (visRes && visRes.success && visRes.sessions) ? visRes.sessions : getCachedPresenceMap();

    let html = `
      <div style="margin: 6px 0 12px 0; font-family: var(--font-mono); line-height: 1.6;">
        <span class="ps-header">Provisioned Account Profiles &amp; Roles (${Object.keys(profiles).length})</span><br><br>
        <table style="border-collapse: collapse; width: 100%; max-width: 760px; font-size: 12px;">
          <thead>
            <tr style="border-bottom: 1px solid #333333; text-align: left; color: #16c60c;">
              <th style="padding: 4px 12px 4px 0;">PROFILE ID</th>
              <th style="padding: 4px 12px;">USERNAME</th>
              <th style="padding: 4px 12px;">ROLE</th>
              <th style="padding: 4px 12px;">ONBOARDING</th>
              <th style="padding: 4px 12px;">PRESENCE</th>
            </tr>
          </thead>
          <tbody>
    `;

    for (const [profileId, meta] of Object.entries(profiles)) {
      const rawUsername = (meta && typeof meta.username === "string") ? meta.username : "unknown";
      const role = (meta && meta.role === "ADMIN") ? "ADMIN" : "USER";
      const displayUser = this.escapeHTML(rawUsername);
      const safeProfileId = this.escapeHTML(profileId);
      const onboardingBadge = (meta && meta.mustChangePassword === true)
        ? `<span style="color:#e5c07b;">PENDING TEMP-PWD</span>`
        : `<span style="color:#16c60c;">ACTIVE</span>`;

      let activeStatus = `<span style="color:#777777;">Offline</span>`;
      for (const s of Object.values(presenceMap || {})) {
        if (s && !s.terminated && (s.profileId === profileId || s.uid === profileId || (s.user && normalizeUsername(s.user) === normalizeUsername(rawUsername)))) {
          activeStatus = s.status === "active" ? `<span style="color:#16c60c;">Active (Live)</span>` : `<span style="color:#e5c07b;">Idle</span>`;
          break;
        }
      }

      html += `
        <tr style="border-bottom: 1px solid #1c1c1c;">
          <td style="padding: 4px 12px 4px 0; color: #888888; font-size: 11px;">${safeProfileId}</td>
          <td style="padding: 4px 12px; color: #cccccc;">${displayUser}</td>
          <td style="padding: 4px 12px; color: ${role === 'ADMIN' ? '#4ec9b0' : '#888888'}; font-weight: ${role === 'ADMIN' ? 'bold' : 'normal'};">${role}</td>
          <td style="padding: 4px 12px;">${onboardingBadge}</td>
          <td style="padding: 4px 12px;">${activeStatus}</td>
        </tr>
      `;
    }

    html += `</tbody></table></div>`;
    this.appendHTML(html);
  }

  async renderSessionsTable() {
    let presenceMap = getCachedPresenceMap();
    const myProfileId = this.currentProfileId || (this.currentUser ? usernameToProfileId(this.currentUser) : this.currentUid);
    if (myProfileId) {
      const res = await fetchVisibleSessions(myProfileId, this.currentRole);
      if (res && !res.success && !res.offline) {
        this.appendRaw(`[ERR] Unable to inspect sessions: ${res.error || 'Access denied'}\n\n`);
        return;
      }
      if (res && res.success && res.sessions) {
        presenceMap = res.sessions;
      }
    }

    const entries = Object.entries(presenceMap || {}).filter(([, s]) => s && !s.terminated);
    const scopeTitle = this.currentRole === "ADMIN"
      ? `Global Active Presence Sessions (${entries.length})`
      : `Your Active Presence Sessions (${entries.length})`;

    let html = `
      <div style="margin: 6px 0 12px 0; font-family: var(--font-mono); line-height: 1.6;">
        <span class="ps-header">${this.escapeHTML(scopeTitle)}</span><br><br>
        <table style="border-collapse: collapse; width: 100%; max-width: 780px; font-size: 12px;">
          <thead>
            <tr style="border-bottom: 1px solid #333333; text-align: left; color: #16c60c;">
              <th style="padding: 4px 12px 4px 0;">SESSION ID</th>
              <th style="padding: 4px 12px;">IDENTITY</th>
              <th style="padding: 4px 12px;">DEVICE</th>
              <th style="padding: 4px 12px;">STATE</th>
              <th style="padding: 4px 12px;">SCOPE</th>
            </tr>
          </thead>
          <tbody>
    `;

    for (const [sid, sess] of entries) {
      const rawUser = (sess && sess.user && typeof sess.user === "string") ? sess.user : "unknown";
      const isSelf = (myProfileId && (sess.profileId === myProfileId || sess.uid === myProfileId)) ||
                     (this.currentUid && sess.writerUid === this.currentUid);
      const isAdminSess = (isSelf && this.currentRole === "ADMIN") || normalizeUsername(rawUser) === "rajghosh06-dev";
      const displayUser = this.escapeHTML(rawUser);
      const rawDevice = (sess && sess.device && typeof sess.device === "string") ? sess.device : (sid ? sid.slice(-8) : "Session");
      const device = this.escapeHTML(rawDevice);
      const userType = isAdminSess ? `<span style="color:#4ec9b0; font-weight:bold;">Admin</span>` : `<span style="color:#cccccc;">User</span>`;
      const statusDot = (sess && sess.status === "active") ? `<span style="color:#16c60c;">[●] Active</span>` : `<span style="color:#e5c07b;">[●] Idle</span>`;
      const safeSid = this.escapeHTML(sid || "");

      html += `
        <tr style="border-bottom: 1px solid #1c1c1c;">
          <td style="padding: 4px 12px 4px 0; color: #888888; font-size: 11px;">${safeSid}</td>
          <td style="padding: 4px 12px; color: #ffffff;">${displayUser}</td>
          <td style="padding: 4px 12px; color: #aaaaaa; font-size: 11px;">${device}</td>
          <td style="padding: 4px 12px;">${statusDot}</td>
          <td style="padding: 4px 12px;">${userType}</td>
        </tr>
      `;
    }

    html += `</tbody></table></div>`;
    this.appendHTML(html);
  }

  /**
   * Renders the /cache status report
   */
  renderCacheStatus() {
    const s = getCacheStatus();
    const quotaColor = s.refetchesUsed >= s.maxRefetches ? "#e81123" : "#4ec9b0";
    const storageDisplay = s.storageEngine === "localStorage"
      ? "localStorage (Persistent 24-Hour TTL)"
      : s.storageEngine === "sessionStorage"
      ? "sessionStorage (Session Fallback 24-Hour TTL)"
      : "None (Memory / Uncached)";

    this.appendHTML(`
      <div style="margin: 6px 0 12px 0; font-family: var(--font-mono); line-height: 1.6;">
        <span class="ps-header">GitHub Repository Indexer - Cache Report</span><br>
        ------------------------------------------------------------------------<br>
        &nbsp;&nbsp;Repository Scope  : <span style="color:#ffffff;">${REPO_CONFIG.repo} (${REPO_CONFIG.branch})</span><br>
        &nbsp;&nbsp;Storage Engine    : <span style="color:#3b8eea;">${storageDisplay}</span><br>
        &nbsp;&nbsp;Cached Item Count : <span style="color:#ffe082;">${s.itemCount.toLocaleString()} files & directories</span><br>
        &nbsp;&nbsp;Cache Timestamp   : <span style="color:#cccccc;">${s.formattedDate}</span><br>
        &nbsp;&nbsp;Cache Age         : <span style="color:#cccccc;">${s.ageFormatted}</span><br>
        &nbsp;&nbsp;TTL Remaining     : <span style="color:${s.isExpired ? '#e81123' : '#16c60c'};">${s.ttlRemainingFormatted}</span><br>
        &nbsp;&nbsp;Session Refetches : <span style="color:${quotaColor}; font-weight:bold;">${s.refetchesUsed}/${s.maxRefetches} used</span> (${s.refetchQuotaRemaining} remaining in this tab session)<br>
        ------------------------------------------------------------------------<br>
        &nbsp;&nbsp;Note: Quota is tracked per browser tab session in sessionStorage.<br><br>
      </div>
    `);
  }

  /**
   * Renders comprehensive help guide with pure ASCII tags
   */
  renderHelp() {
    this.appendHTML(`
      <div style="margin-bottom: 12px; line-height: 1.55;">
        <span style="color: #ffffff; font-weight: bold;">PowerShell 7.6.9 - Repository Explorer</span><br>
        <span style="color: #888888;">Repository: ${REPO_CONFIG.repo}</span><br><br>
        
        <span class="ps-header">1. File & Folder Indexing ('@'):</span><br>
        &nbsp;&nbsp;<span style="color: #ffe082;">@&lt;query&gt;</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Search files & folders in real-time (e.g. <span style="color:#569cd6;">@cypher</span>, <span style="color:#569cd6;">@queue</span>)<br>
        &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;4-line compact menu. Navigable with up/down arrows, Enter to select, Esc to close.<br><br>

        <span class="ps-header">2. In-File Grep Guard ('$'):</span><br>
        &nbsp;&nbsp;<span style="color: #ff8585;">$&lt;pattern&gt;</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Search mounted local repository files or generate clone script.<br><br>

        <span class="ps-header">3. Built-in Slash Commands ('/'):</span><br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/clear</span>, <span style="color: #4ec9b0;">/cls</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Clears terminal history screen and resets viewport scroll<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/re-fetch</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Invalidates cache &amp; refetches tree (6x session quota)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/cache</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Prints cache status, TTL countdown, and quota remaining<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/help</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Displays this reference guide<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/mount</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Mounts local folder via File System Access API<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/unmount</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Detaches the local folder handle and clears offline VFS index<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/set-user &lt;name&gt;</span>&nbsp;&nbsp;Changes prompt username directory (saved to localStorage)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/set-drive &lt;ltr&gt;</span>&nbsp;&nbsp;Changes prompt drive letter (e.g. /set-drive C)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/reset-prompt</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Resets prompt back to newly generated DESKTOP-XXXXXXX on D:<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/serve</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Interactive multi-OS standalone launcher menu (Win/Ubuntu/Linux)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/install-cisco-pkt-compatible</span>&nbsp;&nbsp;Interactive source selector for lab build (${COMPATIBLE_PKT_VERSION})<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/install-cisco-pkt</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Verified installer workflow for latest Cisco Packet Tracer<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/install-winget</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Hardened installer &amp; repair for Windows Package Manager<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/install-wt</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Installs or updates modern Windows Terminal (wt.exe)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/install-pwsh</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Hardened 3-tier installer &amp; upgrader for PowerShell 7<br><br>

        <span class="ps-header">4. Authentication, Sessions &amp; Administrative Commands:</span><br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/reset-password</span>&nbsp;&nbsp;&nbsp;&nbsp;Change your signed-in account password (alias: /pass-reset)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/sessions</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Inspect active sessions (Admin: global, User: own)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/terminate &lt;sid&gt;</span>&nbsp;&nbsp;&nbsp;Terminate a session (Admin: any, User: own)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/terminate-user &lt;user&gt;</span>&nbsp;Terminate all active sessions for user (Admin)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/users</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;List provisioned account profiles &amp; roles (Admin)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/add-user &lt;user&gt;</span>&nbsp;&nbsp;&nbsp;Create account &amp; generate one-time temp password (Admin)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/remove-user &lt;user&gt;</span>&nbsp;Permanently remove user account &amp; presence (Admin)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/reset-user-pwd &lt;user&gt;</span>&nbsp;Generate new temp password &amp; revoke sessions (Admin)<br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">/logout</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Sign out and clean up active session presence<br><br>

        <span class="ps-header">5. Standard PowerShell Commands:</span><br>
        &nbsp;&nbsp;<span style="color: #ffe082;">cd &lt;dir&gt;</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Change directory (e.g. <span style="color:#569cd6;">cd '3rd-Year'</span>, <span style="color:#569cd6;">cd ..</span>, <span style="color:#569cd6;">cd ...</span>, <span style="color:#569cd6;">cd ~</span>)<br>
        &nbsp;&nbsp;<span style="color: #ffe082;">pwd</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Print current virtual directory path<br>
        &nbsp;&nbsp;<span style="color: #ffe082;">ls / dir</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;List current directory contents with authentic styling<br>
        &nbsp;&nbsp;<span style="color: #ffe082;">ls &lt;folder&gt;</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;List contents of folder (e.g. <span style="color:#569cd6;">ls 1st-Year</span>)<br>
        &nbsp;&nbsp;<span style="color: #ffe082;">cat &lt;file&gt;</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Display file contents directly in terminal<br>
        &nbsp;&nbsp;<span style="color: #ffe082;">repo / info</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Display repository metadata and branch information<br><br>

        <span class="ps-header">6. Context-Aware Item Actions:</span><br>
        &nbsp;&nbsp;<span style="color: #4ec9b0;">[DIR]</span>&nbsp;&nbsp;[<span class="key-badge">1</span>] View on GitHub (tree) | [<span class="key-badge">2</span>] Browse in Terminal | [<span class="key-badge">3</span>] Copy Path | [<span class="key-badge">ESC</span>] Cancel<br>
        &nbsp;&nbsp;<span style="color: #e5c07b;">[FILE]</span> [<span class="key-badge">1</span>] View on GitHub (blob) | [<span class="key-badge">2</span>] View Raw | [<span class="key-badge">3</span>] Copy Content | [<span class="key-badge">4</span>] Download | [<span class="key-badge">ESC</span>] Cancel<br><br>

        <span class="ps-header">7. Shortcuts:</span><br>
        &nbsp;&nbsp;<span style="color: #ffffff;">Up / Down</span> : Navigate suggestions / command history &nbsp;•&nbsp; <span style="color: #ffffff;">Enter</span> : Select &nbsp;•&nbsp; <span style="color: #ffffff;">Tab</span> : Autocomplete &nbsp;•&nbsp; <span style="color: #ffffff;">Ctrl+L</span> : Clear<br><br>
      </div>
    `);
  }

  renderRepoInfo() {
    const s = getCacheStatus();
    this.appendHTML(`
      <div style="margin: 6px 0 12px 0; line-height: 1.6;">
        <span class="ps-header">Repository Metadata:</span><br>
        &nbsp;&nbsp;Repository   : <span style="color:#ffffff;">${REPO_CONFIG.repo}</span><br>
        &nbsp;&nbsp;Active Branch: <span style="color:#4ec9b0;">${REPO_CONFIG.branch}</span><br>
        &nbsp;&nbsp;Total Indexed: <span style="color:#ffe082;">${this.items.length.toLocaleString()} items (files & directories)</span><br>
        &nbsp;&nbsp;Cache Engine : <span style="color:#16c60c;">localStorage 24h TTL (${s.ageFormatted})</span><br>
        &nbsp;&nbsp;Refetches    : <span style="color:#4ec9b0;">${s.refetchesUsed}/6 used this session</span><br>
        &nbsp;&nbsp;Status       : <span style="color:#16c60c;">Online</span><br><br>
      </div>
    `);
  }

  escapeHTML(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  resolvePath(targetPath) {
    if (!targetPath && targetPath !== "") return this.cwd;
    let clean = (targetPath || "").trim().replace(/^['"]+|['"]+$/g, "").replace(/\\/g, "/");

    // Root navigations: cd \, cd /, cd ~, cd ..., or empty
    if (clean === "" || clean === "~" || clean === "/" || clean === "\\" || clean === "...") {
      return "";
    }

    // Strip leading drive or repo root if passed e.g. D:/DESKTOP-XXXXXXX/Programming-Related/...
    let isFromRoot = false;
    const repoMatch = clean.match(/Programming-Related\/?(.*)$/i);
    if (repoMatch) {
      clean = repoMatch[1];
      isFromRoot = true;
    }

    // If starts with / or ~ or ..., treat as from root
    if (clean.startsWith("/")) {
      isFromRoot = true;
      clean = clean.replace(/^\/+/, "");
    } else if (clean.startsWith("~/")) {
      isFromRoot = true;
      clean = clean.slice(2);
    } else if (clean.startsWith(".../")) {
      isFromRoot = true;
      clean = clean.slice(4);
    }

    if (clean === "" || clean === "...") {
      return "";
    }

    let parts = (isFromRoot || !this.cwd) ? [] : this.cwd.split("/");
    const segments = clean.split("/").map(s => s.replace(/^['"]+|['"]+$/g, "")).filter(s => s.length > 0 && s !== ".");

    for (const seg of segments) {
      if (seg === "..") {
        if (parts.length > 0) {
          parts.pop();
        }
      } else if (seg === "...") {
        parts = [];
      } else {
        parts.push(seg);
      }
    }

    return parts.join("/");
  }

  isDirectory(targetPath) {
    if (!targetPath || targetPath === "") return true; // root is always a directory
    const norm = targetPath.toLowerCase().replace(/^\/+|\/+$/g, "");
    
    // Check if directly indexed as tree/dir
    const exact = this.items.find(i => i.path.toLowerCase() === norm);
    if (exact && (exact.type === "tree" || exact.type === "dir")) return true;

    // Check if any indexed item starts with norm + "/"
    const hasChildren = this.items.some(i => i.path.toLowerCase().startsWith(norm + "/"));
    return hasChildren;
  }

  isFile(targetPath) {
    if (!targetPath || targetPath === "") return false;
    const norm = targetPath.toLowerCase().replace(/^\/+|\/+$/g, "");
    const exact = this.items.find(i => i.path.toLowerCase() === norm);
    if (exact && exact.type !== "tree" && exact.type !== "dir") return true;
    return false;
  }

  getImmediateChildren(dir = this.cwd) {
    const normDir = (dir || "").replace(/^\/+|\/+$/g, "");
    const prefix = normDir ? normDir.toLowerCase() + "/" : "";
    const childrenMap = new Map();

    for (const item of this.items) {
      const itemPath = item.path;
      const lowerPath = itemPath.toLowerCase();

      if (normDir === "") {
        const slashIdx = itemPath.indexOf("/");
        if (slashIdx === -1) {
          // Direct item at root
          const isDir = item.type === "tree" || item.type === "dir";
          childrenMap.set(lowerPath, {
            name: itemPath,
            isDir: isDir,
            mode: isDir ? "da---" : "-a---",
            date: "31-10-2026  09:00 AM",
            length: isDir ? "" : (item.size ? item.size.toString() : "0"),
            item: item
          });
        } else {
          // Nested item, top level is directory
          const dirName = itemPath.slice(0, slashIdx);
          const lowerDir = dirName.toLowerCase();
          if (!childrenMap.has(lowerDir)) {
            childrenMap.set(lowerDir, {
              name: dirName,
              isDir: true,
              mode: "da---",
              date: "31-10-2026  09:00 AM",
              length: "",
              item: null
            });
          }
        }
      } else {
        if (lowerPath === normDir.toLowerCase() && (item.type === "tree" || item.type === "dir")) {
          continue;
        }
        if (lowerPath.startsWith(prefix)) {
          const rest = itemPath.slice(prefix.length);
          const slashIdx = rest.indexOf("/");
          if (slashIdx === -1) {
            const isDir = item.type === "tree" || item.type === "dir";
            const lowerChild = rest.toLowerCase();
            childrenMap.set(lowerChild, {
              name: rest,
              isDir: isDir,
              mode: isDir ? "da---" : "-a---",
              date: "31-10-2026  09:00 AM",
              length: isDir ? "" : (item.size ? item.size.toString() : "0"),
              item: item
            });
          } else {
            const subDirName = rest.slice(0, slashIdx);
            const lowerSubDir = subDirName.toLowerCase();
            if (!childrenMap.has(lowerSubDir)) {
              childrenMap.set(lowerSubDir, {
                name: subDirName,
                isDir: true,
                mode: "da---",
                date: "31-10-2026  09:00 AM",
                length: "",
                item: null
              });
            }
          }
        }
      }
    }

    return Array.from(childrenMap.values()).sort((a, b) => {
      if (a.isDir && !b.isDir) return -1;
      if (!a.isDir && b.isDir) return 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
  }

  handleCd(target) {
    const rawTarget = (target || "").trim();
    const cleanTarget = rawTarget.replace(/^['"]+|['"]+$/g, "").trim();

    if (!cleanTarget || cleanTarget === "~" || cleanTarget === "/" || cleanTarget === "\\" || cleanTarget === "...") {
      this.cwd = "";
      this.updatePromptDisplay();
      return;
    }

    const resolved = this.resolvePath(cleanTarget);

    if (this.isDirectory(resolved)) {
      this.cwd = resolved;
      this.updatePromptDisplay();
    } else {
      const displayTarget = cleanTarget.replace(/\//g, "\\");
      let fullDisplayPath;
      if (/^[A-Za-z]:\\/.test(displayTarget)) {
        fullDisplayPath = displayTarget;
      } else if (this.cwd) {
        fullDisplayPath = `${this.drive}:\\${this.userOrDevice}\\Programming-Related\\${this.cwd.replace(/\//g, '\\')}\\${displayTarget}`;
      } else {
        fullDisplayPath = `${this.drive}:\\${this.userOrDevice}\\Programming-Related\\${displayTarget}`;
      }
      this.appendRaw(`Set-Location : Cannot find path '${fullDisplayPath}' because it does not exist.\n\n`);
    }
  }

  executeCd(target) {
    return this.handleCd(target);
  }

  executePwd() {
    const fullPath = this.getPromptPath();
    this.appendHTML(`
      <div style="margin: 4px 0 10px 0; font-family: var(--font-mono); line-height: 1.5;">
        <span class="ps-header">Path</span><br>
        <span class="ps-header">----</span><br>
        <span style="color: #ffffff;">${this.escapeHTML(fullPath)}</span>
      </div>
      <br>
    `);
  }

  async executeCat(target) {
    const rawTarget = (target || "").trim();
    if (!rawTarget) {
      this.appendRaw("Usage: cat <filename>\n\n");
      return;
    }

    const cleanTarget = rawTarget.replace(/^['"]+|['"]+$/g, "").trim();
    const resolved = this.resolvePath(cleanTarget);

    // If target is directory
    if (this.isDirectory(resolved)) {
      this.appendRaw(`Get-Content : Cannot read '${cleanTarget}' because it is a directory.\n\n`);
      return;
    }

    // Check if target file exists in repository
    if (!this.isFile(resolved)) {
      const displayTarget = cleanTarget.replace(/\//g, "\\");
      let fullDisplayPath;
      if (/^[A-Za-z]:\\/.test(displayTarget)) {
        fullDisplayPath = displayTarget;
      } else if (this.cwd) {
        fullDisplayPath = `${this.drive}:\\${this.userOrDevice}\\Programming-Related\\${this.cwd.replace(/\//g, '\\')}\\${displayTarget}`;
      } else {
        fullDisplayPath = `${this.drive}:\\${this.userOrDevice}\\Programming-Related\\${displayTarget}`;
      }
      this.appendRaw(`Get-Content : Cannot find path '${fullDisplayPath}' because it does not exist.\n\n`);
      return;
    }

    // Check binary extensions
    const ext = resolved.split('.').pop().toLowerCase();
    const binaryExts = new Set([
      'pkt', 'png', 'jpg', 'jpeg', 'gif', 'ico', 'pdf', 'zip', 'tar', 
      'gz', '7z', 'exe', 'bin', 'iso', 'dll', 'mp4', 'mp3', 'docx', 'xlsx', 'pptx'
    ]);
    if (binaryExts.has(ext)) {
      this.appendRaw(
        `[WARN] Binary file detected: '${cleanTarget}'. Terminal streaming suppressed.\n` +
        `Use '@${cleanTarget}' to download or inspect in GitHub.\n\n`
      );
      return;
    }

    // Stream text content
    try {
      let content = null;

      // Primary: GitHub Raw stream
      try {
        const rawUrl = `https://raw.githubusercontent.com/rajghosh06-dev/Programming-Related/main/${encodeURI(resolved)}`;
        const res = await fetch(rawUrl);
        if (res.ok) {
          content = await res.text();
        }
      } catch (e) {}

      // Fallback: local file if offline or hosted locally
      if (content === null) {
        try {
          const localRes = await fetch(`./${encodeURI(resolved)}`);
          if (localRes.ok) {
            content = await localRes.text();
          }
        } catch (e) {}
      }

      if (content !== null) {
        this.appendHTML(`
          <div class="cat-output" style="margin: 6px 0 12px 0; font-family: var(--font-mono); font-size: 13px; line-height: 1.45; white-space: pre-wrap; word-break: break-all; color: #cccccc;">${this.escapeHTML(content)}</div>
        `);
      } else {
        this.appendRaw(`[ERR] Failed to load content for '${cleanTarget}'. Network or repository resource unavailable.\n\n`);
      }
    } catch (err) {
      this.appendRaw(`[ERR] Could not read file '${cleanTarget}': ${err.message}\n\n`);
    }
  }

  async previewFileContent(filePath) {
    return this.executeCat(filePath);
  }

  runLs(dir = this.cwd) {
    return this.renderDirectoryListing(dir);
  }

  /**
   * Renders PowerShell 'ls' or 'dir' listing with dynamic prompt path
   */
  renderDirectoryListing(subFolder = "") {
    let targetDir = this.cwd;
    if (subFolder && subFolder.trim().length > 0 && subFolder !== this.cwd) {
      const cleanSub = subFolder.replace(/^['"]+|['"]+$/g, "").trim();
      targetDir = this.resolvePath(cleanSub);
      if (!this.isDirectory(targetDir)) {
        const displayTarget = cleanSub.replace(/\//g, "\\");
        let fullDisplayPath;
        if (/^[A-Za-z]:\\/.test(displayTarget)) {
          fullDisplayPath = displayTarget;
        } else if (this.cwd) {
          fullDisplayPath = `${this.drive}:\\${this.userOrDevice}\\Programming-Related\\${this.cwd.replace(/\//g, '\\')}\\${displayTarget}`;
        } else {
          fullDisplayPath = `${this.drive}:\\${this.userOrDevice}\\Programming-Related\\${displayTarget}`;
        }
        this.appendRaw(`Get-ChildItem : Cannot find path '${fullDisplayPath}' because it does not exist.\n\n`);
        return;
      }
    }

    const dirPath = targetDir
      ? `${this.drive}:\\${this.userOrDevice}\\Programming-Related\\${targetDir.replace(/\//g, '\\')}`
      : `${this.drive}:\\${this.userOrDevice}\\Programming-Related`;

    const entries = this.getImmediateChildren(targetDir);

    // Build authentic HTML directory listing with green headers (#16C60C) and blue directory background (#005FB8)
    let rowsHtml = "";
    entries.forEach(entry => {
      const modeCol = entry.mode.padEnd(7, " ");
      const dateCol = entry.date.padEnd(22, " ");
      const lengthCol = (entry.length || "").padStart(14, " ");
      const nameHtml = entry.isDir
        ? `<span class="ps-dir badge-folder">${this.escapeHTML(entry.name)}</span>`
        : `<span class="ps-file">${this.escapeHTML(entry.name)}</span>`;

      rowsHtml += `<div class="ps-row">${modeCol}${dateCol}${lengthCol} ${nameHtml}</div>`;
    });

    const listingHtml = `
      <div class="ps-listing">
        <div class="ps-dir-path">&nbsp;&nbsp;&nbsp;&nbsp;Directory: ${this.escapeHTML(dirPath)}</div>
        <div class="ps-header">Mode&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;LastWriteTime&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Length Name</div>
        <div class="ps-header">----&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;-------------&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;------ ----</div>
        ${rowsHtml}
      </div>
      <br>
    `;

    this.appendHTML(listingHtml);
  }

  resetPrompt(statusMessage = "") {
    if (this._logoutInProgress || this.mode === "AUTH" || this.authState === "AUTH_SIGNING_OUT" || this.isInputDisabled) {
      return;
    }
    if (statusMessage) {
      this.appendRaw(`${this.getPromptPrefix()}${this.input.value}\n${statusMessage}\n\n`);
    } else {
      this.appendRaw("\n");
    }
    this.input.value = "";
    this.actions.style.display = "none";
    this.actions.innerHTML = "";
    this.hideSuggestions();
    this.hideGrepWarning();
    this.closeGrepResults();
    this.mode = "INPUT";
    this.actionMode = null;
    this.activeItem = null;
    this.updatePromptDisplay();
    this.input.focus();
    this.updateCaret();
    this.scrollBottom();
  }
}
