/**
 * GitHub API fetcher and persistent storage cache manager
 * with 24-hour TTL, storage tier fallback (localStorage -> sessionStorage),
 * upfront quota reservation, concurrency protection, and rate-limit awareness
 * for rajghosh06-dev/Programming-Related
 */

export const REPO_CONFIG = {
  owner: "rajghosh06-dev",
  repo: "Programming-Related",
  branch: "main",
  apiUrl: "https://api.github.com/repos/rajghosh06-dev/Programming-Related/git/trees/main?recursive=1",
  cacheKey: "pwsh_gh_tree_cache_rajghosh06",
  cacheTimestampKey: "pwsh_gh_tree_cache_time_rajghosh06",
  refetchQuotaKey: "pwsh_gh_refetch_quota_session",
  ttlMs: 24 * 60 * 60 * 1000, // 24 Hours in milliseconds
  maxSessionRefetches: 6,
  defaultTimeoutMs: 12000
};

export function getEffectiveApiTimeout() {
  if (typeof window !== "undefined" && typeof window.__PR_API_TIMEOUT_MS === "number") {
    return window.__PR_API_TIMEOUT_MS;
  }
  if (typeof globalThis !== "undefined" && typeof globalThis.__PR_API_TIMEOUT_MS === "number") {
    return globalThis.__PR_API_TIMEOUT_MS;
  }
  return REPO_CONFIG.defaultTimeoutMs;
}

// Concurrency mutex flag for in-flight refetch operations
let isRefetchInProgress = false;

/**
 * Curated offline fallback dataset in case of network loss or GitHub API rate limits
 */
const OFFLINE_FALLBACK = [
  { path: ".gitattributes", type: "blob", size: 1132, mode: "100644" },
  { path: ".gitignore", type: "blob", size: 1188, mode: "100644" },
  { path: "LICENSE", type: "blob", size: 1090, mode: "100644" },
  { path: "note.md", type: "blob", size: 1896, mode: "100644" },
  { path: "README.md", type: "blob", size: 13641, mode: "100644" },
  { path: ".github", type: "tree", size: 0, mode: "040000" },
  { path: ".github/profile/README.md", type: "blob", size: 13552, mode: "100644" },
  { path: ".github/readme-automation/generate_readme.py", type: "blob", size: 15351, mode: "100644" },
  { path: ".github/readme-automation/analyze_repo.py", type: "blob", size: 5424, mode: "100644" },
  { path: ".github/workflows/sync-readme.yml", type: "blob", size: 2766, mode: "100644" },
  { path: "1st-Year", type: "tree", size: 0, mode: "040000" },
  { path: "1st-Year/Others/RAPTOR PROGRAMS/Break Statement.c", type: "blob", size: 450, mode: "100644" },
  { path: "1st-Year/Others/RAPTOR PROGRAMS/CONTINUE Statement.c", type: "blob", size: 430, mode: "100644" },
  { path: "1st-Year/Others/RAPTOR PROGRAMS/GOTO Statement.c", type: "blob", size: 520, mode: "100644" },
  { path: "2nd-Year", type: "tree", size: 0, mode: "040000" },
  { path: "2nd-Year/2-1/DATA STRUCTURES [C Language]/24R11A6685/CLASS/CIRCULAR QUEUE/CircularQueue.c", type: "blob", size: 2310, mode: "100644" },
  { path: "2nd-Year/2-1/DATA STRUCTURES [C Language]/24R11A6685/CLASS/DEQUE/DoubleEndedQueue.c", type: "blob", size: 2780, mode: "100644" },
  { path: "2nd-Year/2-1/DATA STRUCTURES [C Language]/24R11A6685/TEMP/MergeSort.c", type: "blob", size: 1845, mode: "100644" },
  { path: "2nd-Year/2-1/DATA STRUCTURES [C Language]/24R11A6685/TEMP/ParenthesisChecker.c", type: "blob", size: 1420, mode: "100644" },
  { path: "2nd-Year/2-1/DATA STRUCTURES [C Language]/24R11A6685/TREE/BTree.c", type: "blob", size: 3890, mode: "100644" },
  { path: "2nd-Year/2-1/DATA STRUCTURES [C Language]/24R11A6685/WEEK1/AdditionPolinomial.c", type: "blob", size: 1980, mode: "100644" },
  { path: "2nd-Year/2-2/Assembly-Language-Programming", type: "tree", size: 0, mode: "040000" },
  { path: "3rd-Year", type: "tree", size: 0, mode: "040000" },
  { path: "CN", type: "tree", size: 0, mode: "040000" },
  { path: "CN/SocketProgramming/client.c", type: "blob", size: 1650, mode: "100644" },
  { path: "CN/SocketProgramming/server.c", type: "blob", size: 1820, mode: "100644" },
  { path: "tools", type: "tree", size: 0, mode: "040000" }
];

/**
 * Reads the cached items atomically from localStorage or sessionStorage
 * if within the 24-hour TTL. Never mixes timestamps and payloads across storage tiers.
 * If both tiers hold valid pairs, prefers the tier with the most recent timestamp.
 * @returns {{ items: Array, timestamp: number, ageMs: number, storage: string } | null}
 */
export function loadCachedIndex() {
  let localResult = null;
  let sessionResult = null;

  // 1. Try localStorage complete pair
  try {
    if (typeof localStorage !== "undefined" && localStorage) {
      const rawTime = localStorage.getItem(REPO_CONFIG.cacheTimestampKey);
      const rawData = localStorage.getItem(REPO_CONFIG.cacheKey);
      if (rawData && rawTime) {
        const timestamp = parseInt(rawTime, 10);
        if (!isNaN(timestamp)) {
          const ageMs = Date.now() - timestamp;
          if (ageMs < REPO_CONFIG.ttlMs) {
            const items = JSON.parse(rawData);
            if (Array.isArray(items) && items.length > 0) {
              localResult = { items, timestamp, ageMs, storage: "localStorage" };
            }
          } else {
            console.info(`[Indexer] localStorage cache expired (Age: ${formatDuration(ageMs)}, TTL: 24h).`);
          }
        }
      }
    }
  } catch (err) {
    console.warn("[Indexer] Failed reading localStorage cache:", err);
  }

  // 2. Try sessionStorage fallback complete pair
  try {
    if (typeof sessionStorage !== "undefined" && sessionStorage) {
      const rawTime = sessionStorage.getItem(REPO_CONFIG.cacheTimestampKey);
      const rawData = sessionStorage.getItem(REPO_CONFIG.cacheKey);
      if (rawData && rawTime) {
        const timestamp = parseInt(rawTime, 10);
        if (!isNaN(timestamp)) {
          const ageMs = Date.now() - timestamp;
          if (ageMs < REPO_CONFIG.ttlMs) {
            const items = JSON.parse(rawData);
            if (Array.isArray(items) && items.length > 0) {
              sessionResult = { items, timestamp, ageMs, storage: "sessionStorage" };
            }
          } else {
            console.info(`[Indexer] sessionStorage fallback cache expired (Age: ${formatDuration(ageMs)}, TTL: 24h).`);
          }
        }
      }
    }
  } catch (err) {
    console.warn("[Indexer] Failed reading sessionStorage cache:", err);
  }

  // Return newer complete pair if both exist, otherwise whichever is valid
  if (localResult && sessionResult) {
    return (localResult.timestamp >= sessionResult.timestamp) ? localResult : sessionResult;
  }
  return localResult || sessionResult || null;
}

/**
 * Internal helper to write cache payload and timestamp to a single storage tier.
 * Preserves existing valid cache on quota errors (fail-safe rollback).
 * Handles partial writes atomically: if timestamp write fails after payload write,
 * rolls back payload to previous valid state if available, or purges to avoid mismatch.
 * @param {Storage} storage
 * @param {string} storageName
 * @param {Array} items
 * @param {number|string} now
 * @returns {boolean}
 */
function tryWriteStorageTier(storage, storageName, items, now) {
  if (typeof storage === "undefined" || !storage) return false;

  let prevKey = null;
  let prevTime = null;
  let hadValidPair = false;

  try {
    prevKey = storage.getItem(REPO_CONFIG.cacheKey);
    prevTime = storage.getItem(REPO_CONFIG.cacheTimestampKey);
    if (prevKey && prevTime) {
      hadValidPair = true;
    }
  } catch (readErr) {
    return false;
  }

  const payload = JSON.stringify(items);
  let stage = 0; // 0: nothing written, 1: cacheKey written, 2: both written

  try {
    storage.setItem(REPO_CONFIG.cacheKey, payload);
    stage = 1;
    storage.setItem(REPO_CONFIG.cacheTimestampKey, now.toString());
    stage = 2;
    console.info(`[Indexer] Successfully saved ${items.length} items to ${storageName} cache.`);
    return true;
  } catch (err) {
    console.warn(`[Indexer] ${storageName} write failed at stage ${stage}:`, err);
    if (stage === 1) {
      // Partial write: cacheKey was updated, but cacheTimestampKey failed!
      if (hadValidPair && prevKey !== null) {
        try {
          storage.setItem(REPO_CONFIG.cacheKey, prevKey);
          console.info(`[Indexer] Successfully rolled back ${storageName} payload to previous valid state.`);
        } catch (rollbackErr) {
          try {
            storage.removeItem(REPO_CONFIG.cacheKey);
            storage.removeItem(REPO_CONFIG.cacheTimestampKey);
          } catch (e) {}
        }
      } else {
        try {
          storage.removeItem(REPO_CONFIG.cacheKey);
          storage.removeItem(REPO_CONFIG.cacheTimestampKey);
        } catch (e) {}
      }
    } else if (stage === 0) {
      // Failed on first write (e.g. QuotaExceededError).
      // DO NOT delete existing valid keys! The previous valid cache remains untouched.
      if (hadValidPair) {
        console.info(`[Indexer] Preserved existing last-known-good cache in ${storageName}.`);
      }
    }
    return false;
  }
}

/**
 * Persists indexed items into storage with current timestamp.
 * Attempts localStorage first; falls back to sessionStorage if quota is exceeded.
 * Preserves last-known-good cache on write failures and cleans up partial writes.
 * @param {Array} items
 * @returns {{ success: boolean, storage: "localStorage" | "sessionStorage" | "memory" }}
 */
export function saveIndexToStorage(items) {
  const now = Date.now().toString();

  // Attempt 1: localStorage
  if (typeof localStorage !== "undefined" && tryWriteStorageTier(localStorage, "localStorage", items, now)) {
    return { success: true, storage: "localStorage" };
  }

  // Attempt 2: sessionStorage fallback
  if (typeof sessionStorage !== "undefined" && tryWriteStorageTier(sessionStorage, "sessionStorage", items, now)) {
    return { success: true, storage: "sessionStorage" };
  }

  console.warn("[Indexer] Both web storage tiers failed. Operating in memory-only mode.");
  return { success: false, storage: "memory" };
}

/**
 * Safely extracts a header value even if headers is null, undefined,
 * or lacks a .get() method.
 * @param {Response} response
 * @param {string} headerName
 * @returns {string|null}
 */
export function getSafeHeader(response, headerName) {
  if (!response || !response.headers) return null;
  const target = headerName.toLowerCase();
  if (typeof response.headers.get === "function") {
    try {
      return response.headers.get(headerName);
    } catch {
      return null;
    }
  }
  if (typeof response.headers === "object") {
    for (const [k, v] of Object.entries(response.headers)) {
      if (k.toLowerCase() === target) return v;
    }
  }
  return null;
}

/**
 * Fetches the git tree directly from GitHub API with rate-limit and defensive response handling.
 * Uses getEffectiveApiTimeout() (12s default). Rejects truncated tree responses (>100,000 entries).
 * Differentiates primary rate limits (remaining: 0), secondary abuse rate limits,
 * HTTP 429 too-many-requests, and standard HTTP 403 access forbidden errors.
 * @param {number} [customTimeout] Optional timeout override in ms
 * @returns {Promise<Array>}
 */
export async function fetchTreeFromGitHub(customTimeout) {
  const timeoutMs = typeof customTimeout === "number" ? customTimeout : getEffectiveApiTimeout();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let response;
    try {
      response = await fetch(REPO_CONFIG.apiUrl, {
        signal: controller.signal,
        headers: {
          "Accept": "application/vnd.github.v3+json"
        }
      });
    } catch (networkErr) {
      if (networkErr.name === "AbortError" || controller.signal.aborted) {
        throw new Error(`GitHub API request timed out after ${timeoutMs}ms.`);
      }
      throw new Error(`GitHub API network request failed: ${networkErr.message}`);
    }

    if (!response) {
      throw new Error("No response received from GitHub API.");
    }

    const contentType = getSafeHeader(response, "content-type") || "";
    const remaining = getSafeHeader(response, "x-ratelimit-remaining");
    const resetTime = getSafeHeader(response, "x-ratelimit-reset");
    const retryAfter = getSafeHeader(response, "retry-after");

    if (!response.ok) {
      if (response.status === 429) {
        let msg = "GitHub API rate limit exceeded (HTTP 429: Too Many Requests).";
        if (retryAfter) {
          msg += ` Retry after ${retryAfter} seconds.`;
        }
        msg += " Preserving existing cached index.";
        throw new Error(msg);
      }

      if (response.status === 403) {
        if (remaining === "0") {
          let msg = "GitHub API primary rate limit exceeded (HTTP 403: 0 requests remaining).";
          if (resetTime) {
            const resetDate = new Date(parseInt(resetTime, 10) * 1000);
            msg += ` Rate limit resets at ${resetDate.toLocaleTimeString()}.`;
          }
          msg += " Preserving existing cached index.";
          throw new Error(msg);
        }

        if (retryAfter) {
          let msg = `GitHub API secondary rate limit reached (HTTP 403). Retry after ${retryAfter} seconds. Preserving existing cached index.`;
          throw new Error(msg);
        }

        let bodyText = "";
        try {
          bodyText = await response.text();
        } catch (e) {}

        if (bodyText && bodyText.toLowerCase().includes("secondary rate limit")) {
          throw new Error("GitHub API secondary rate limit detected (HTTP 403). Please wait before retrying. Preserving existing cached index.");
        }

        throw new Error("GitHub API access forbidden (HTTP 403: Forbidden). Repository access denied or restricted by network policy.");
      }

      if (response.status === 404) {
        throw new Error("GitHub repository or branch not found (HTTP 404).");
      }
      if (response.status >= 500) {
        throw new Error(`GitHub API server error (HTTP ${response.status}: ${response.statusText || "Internal Server Error"}).`);
      }

      throw new Error(`GitHub API HTTP ${response.status}: ${response.statusText || "Unknown Error"}`);
    }

    if (contentType && !contentType.includes("json") && !contentType.includes("application/vnd.github")) {
      throw new Error(`Unexpected Content-Type from GitHub API: ${contentType}`);
    }

    let text;
    try {
      text = await response.text();
    } catch (readErr) {
      throw new Error(`Failed to read response body: ${readErr.message}`);
    }

    if (!text || !text.trim()) {
      throw new Error("Empty response body from GitHub API.");
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch (parseErr) {
      throw new Error(`Invalid JSON response from GitHub API: ${parseErr.message}`);
    }

    if (!data || typeof data !== "object" || !data.tree || !Array.isArray(data.tree) || data.tree.length === 0) {
      throw new Error("Invalid GitHub API response: 'tree' array missing or empty.");
    }

    // Reject truncated responses to prevent cache poisoning
    if (data.truncated) {
      throw new Error("GitHub repository tree response is truncated (>100,000 entries). Incomplete index rejected to preserve cache integrity.");
    }

    // Normalize items to preserve memory and storage footprint
    return data.tree.map(item => ({
      path: (item && item.path) ? String(item.path) : "",
      type: (item && item.type) ? String(item.type) : "blob",
      size: (item && typeof item.size === "number") ? item.size : 0,
      mode: (item && item.mode) ? String(item.mode) : "100644"
    }));
  } catch (err) {
    if (err.name === "AbortError" || controller.signal.aborted) {
      throw new Error(`GitHub API request timed out after ${timeoutMs}ms.`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Retrieves the full tree index.
 * On normal page loads/refreshes, loads strictly from storage if valid (within 24h).
 * Does NOT hit GitHub API if valid cache exists.
 * @returns {Promise<Array>}
 */
export async function getRepositoryIndex() {
  // 1. Check persistent storage cache first (24h TTL)
  const cached = loadCachedIndex();
  if (cached) {
    console.info(`[Indexer] Loaded ${cached.items.length} items from ${cached.storage} cache (Age: ${formatDuration(cached.ageMs)}).`);
    return cached.items;
  }

  // 2. No valid cache, fetch fresh data from GitHub API
  try {
    const items = await fetchTreeFromGitHub();
    saveIndexToStorage(items);
    return items;
  } catch (networkErr) {
    console.warn("[Indexer] Initial tree fetch failed, falling back:", networkErr.message);
    throw networkErr;
  }
}

/**
 * Manually refetches the GitHub tree with a per-tab session limit of 6 refetches.
 * Reserves quota upfront, prevents concurrent requests, and preserves existing cache on failure.
 * Fails closed if session storage is unavailable or cannot persist quota reservation.
 * @returns {Promise<{ items: Array, refetchesUsed: number, remainingQuota: number, storage: string }>}
 */
export async function refetchRepositoryIndex() {
  if (isRefetchInProgress) {
    throw new Error("[!] A refetch operation is already in progress. Please wait for it to complete.");
  }

  // Acquire concurrency mutex
  isRefetchInProgress = true;

  try {
    // 1. Verify sessionStorage accessibility and current count
    let used = 0;
    try {
      if (typeof sessionStorage === "undefined" || !sessionStorage) {
        throw new Error("Session storage is not supported or accessible.");
      }
      const val = sessionStorage.getItem(REPO_CONFIG.refetchQuotaKey);
      const parsed = parseInt(val || "0", 10);
      used = isNaN(parsed) ? 0 : parsed;
    } catch (readErr) {
      throw new Error(`[!] Cannot verify refetch session quota: ${readErr.message}. Refetch aborted to prevent unmetered requests.`);
    }

    // 2. Enforce 6-attempt boundary
    if (used >= REPO_CONFIG.maxSessionRefetches) {
      throw new Error(`[!] Refetch limit reached (${REPO_CONFIG.maxSessionRefetches}/${REPO_CONFIG.maxSessionRefetches} used in this tab session). Try again in a new session.`);
    }

    // 3. Upfront quota reservation: persist BEFORE sending network request
    const newCount = used + 1;
    try {
      sessionStorage.setItem(REPO_CONFIG.refetchQuotaKey, newCount.toString());
      const verified = sessionStorage.getItem(REPO_CONFIG.refetchQuotaKey);
      if (verified !== newCount.toString()) {
        throw new Error("Verification mismatch after writing session quota.");
      }
    } catch (writeErr) {
      throw new Error(`[!] Failed to persist session quota reservation: ${writeErr.message}. Refetch aborted to protect rate limits.`);
    }

    // 4. Perform live fetch bypassing cache
    const items = await fetchTreeFromGitHub();

    // 5. Persist fresh data safely; does not destroy old cache on failure
    const saveResult = saveIndexToStorage(items);

    return {
      items,
      refetchesUsed: newCount,
      remainingQuota: Math.max(0, REPO_CONFIG.maxSessionRefetches - newCount),
      storage: saveResult.storage
    };
  } finally {
    // Release concurrency mutex in all code paths
    isRefetchInProgress = false;
  }
}

/**
 * Returns the current session refetch count from sessionStorage
 * @returns {number}
 */
export function getRefetchCount() {
  try {
    if (typeof sessionStorage !== "undefined") {
      const val = sessionStorage.getItem(REPO_CONFIG.refetchQuotaKey);
      const count = parseInt(val || "0", 10);
      return isNaN(count) ? 0 : count;
    }
  } catch (e) {}
  return 0;
}

/**
 * Returns formatted cache status details for /cache command
 */
export function getCacheStatus() {
  const cached = loadCachedIndex();
  const refetchesUsed = getRefetchCount();
  const maxRefetches = REPO_CONFIG.maxSessionRefetches;

  if (cached) {
    const remainingTtlMs = Math.max(0, REPO_CONFIG.ttlMs - cached.ageMs);
    return {
      hasCache: true,
      storageEngine: cached.storage, // "localStorage" or "sessionStorage"
      itemCount: cached.items.length,
      timestamp: cached.timestamp,
      formattedDate: new Date(cached.timestamp).toLocaleString(),
      ageMs: cached.ageMs,
      ageFormatted: formatDuration(cached.ageMs),
      ttlRemainingFormatted: formatDuration(remainingTtlMs),
      isExpired: false,
      refetchesUsed,
      refetchQuotaRemaining: Math.max(0, maxRefetches - refetchesUsed),
      maxRefetches
    };
  }

  return {
    hasCache: false,
    storageEngine: "None",
    itemCount: 0,
    timestamp: 0,
    formattedDate: "Never",
    ageMs: 0,
    ageFormatted: "N/A",
    ttlRemainingFormatted: "Expired / Empty",
    isExpired: true,
    refetchesUsed,
    refetchQuotaRemaining: Math.max(0, maxRefetches - refetchesUsed),
    maxRefetches
  };
}

/**
 * Formats milliseconds into human-readable duration
 */
export function formatDuration(ms) {
  if (ms < 1000) return "Just now";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  if (minutes < 60) {
    return `${minutes}m ${remSeconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${remMinutes}m`;
}

/**
 * Returns fallback items if offline
 */
export function getOfflineFallback() {
  return OFFLINE_FALLBACK;
}
