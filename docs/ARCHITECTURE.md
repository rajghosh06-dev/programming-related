# System Architecture & Technical Specifications

This document outlines the architectural blueprint, client-side indexing engine, storage caching system, polyglot desktop launcher hierarchy, and enterprise alignment tooling implemented in the **Windows 11 Terminal — Web Explorer** for `rajghosh06-dev/Programming-Related`.

---

## 1. Zero-Backend Client-Side Indexing Engine

The application delivers sub-millisecond search across 4,400+ coursework assets without requiring dedicated server infrastructure, databases, or microservice backends.

```mermaid
flowchart TD
    Client([User Browser]) --> Boot[api.js: loadRepositoryTree]
    Boot --> CheckCache{Cache Valid in<br/>localStorage?}
    
    CheckCache -->|Hit: Age < 24h| Hydrate[Hydrate Memory Index]
    CheckCache -->|Miss: Expired / First Run| FetchAPI[Fetch GitHub Git Trees API]
    
    FetchAPI -->|HTTP 200 OK| Validate[Sanitize & Parse Tree Blobs]
    Validate --> WriteStore[Persist payload to localStorage]
    WriteStore --> Hydrate
    
    FetchAPI -->|HTTP 403 Rate Limit / Error| Fallback[Load Offline Curated Fallback]
    Fallback --> Hydrate
    
    Hydrate --> AutocompleteEngine[terminal.js: Autocomplete & Command Dispatcher]
```

### GitHub Git Trees Recursive API
The primary data source is GitHub's Git Trees API:
```http
GET https://api.github.com/repos/rajghosh06-dev/Programming-Related/git/trees/main?recursive=1
Accept: application/vnd.github.v3+json
```
- **Single HTTP Request**: By querying the Git Tree recursively at branch `main`, the explorer retrieves the complete metadata hierarchy for thousands of files in a single compressed JSON payload.
- **Tree Normalization**: Blobs (`type: "blob"`) and sub-trees (`type: "tree"`) are extracted, mapped with path strings, byte sizes, and access modes (`100644` standard blob, `040000` directory tree).
- **In-Memory Trie & Substring Lookup**: Autocomplete operates entirely in client RAM. Queries prefixed with `@` perform real-time substring filtering against cached paths with sub-millisecond response times.

---

## 2. Storage & Rate-Limit Management

GitHub restricts unauthenticated IP addresses to 60 API requests per hour. To guarantee resilience and uninterrupted operation, a strict two-layer caching and quota engine is enforced.

### 2.1 24-Hour TTL Persistent Storage Cache
Indexed repository trees are serialized and stored directly in browser web storage:
- **Cache Keys**:
  - `pwsh_gh_tree_cache_rajghosh06`: Serialized JSON array of repository entries.
  - `pwsh_gh_tree_cache_time_rajghosh06`: Unix epoch timestamp of initial fetch.
- **Storage Tier Hierarchy**:
  - **Primary**: `localStorage` (persistent across reloads and browser restarts).
  - **Secondary Fallback**: `sessionStorage` (used automatically if `localStorage` quota is exceeded).
  - Both keys (payload and timestamp) are always read and written as an atomic pair, preventing stale timestamp mismatches across storage tiers.
- **Time-to-Live (TTL)**: `24 hours` (`86,400,000 ms`).
- **Cache Hit Validation**: Upon every page boot, the engine checks whether `Date.now() - timestamp < ttlMs`. If valid, the network request is completely bypassed, eliminating latency and preserving API quotas.

### 2.2 Upfront Quota Reservation & Concurrency Guard
Manual cache invalidation can be initiated by the user via `/re-fetch`. To prevent rate-limit exhaustion:
- An in-flight concurrency mutex (`isRefetchInProgress`) prevents duplicate simultaneous network requests.
- An ephemeral per-tab session counter (`pwsh_gh_refetch_quota_session`) in `sessionStorage` tracks manual refresh invocations.
- A hard quota limit of **6 refetches per tab session** is enforced.
- **Upfront Reservation**: The quota attempt is consumed *before* the network request begins, preventing repeated retries from bypassing quotas on HTTP 403, 429, or network errors.
- **Safe Failure**: If a network request fails or times out, the existing cached repository index is strictly preserved and never destroyed.

### 2.3 Curated Offline Fallback Dataset
If network access is unavailable or an unauthenticated rate-limit (HTTP 403) is encountered on first boot, `api.js` automatically fails over to an internal curated dataset (`OFFLINE_FALLBACK`) containing primary coursework directories (`1st-Year`, `2nd-Year`, `3rd-Year`, `CN`, `tools`, `LICENSE`, `README.md`).

---

## 3. Multi-Tier Standalone Desktop Runtime (`launch-terminal.bat`)

The terminal can be launched as an isolated native desktop application on Windows using `launch-terminal.bat`. The launcher executes environment baselining, selects an available local port without terminating unrelated applications, spawns an isolated background web server with exact PID tracking, verifies HTTP readiness, and boots the application through a 4-tier desktop shell hierarchy.

```mermaid
flowchart TD
    RunBat[launch-terminal.bat] --> DetectOS[Detect Windows 10/11 Build]
    DetectOS --> Baseline[Check wt.exe & PowerShell 7 pwsh.exe]
    Baseline --> PortScan[Probe Available Port 8000-8010]
    
    PortScan --> ServerDetect{Detect Server Runtime}
    ServerDetect -->|Python Found| PySrv[Spawn python -m http.server & Track PID]
    ServerDetect -->|Node / npx Found| NodeSrv[Spawn npx serve & Track PID]
    ServerDetect -->|PHP CLI Found| PhpSrv[Spawn php -S & Track PID]
    ServerDetect -->|None Found| PwshSrv[Spawn PowerShell HttpListener & Track PID]
    
    PySrv & NodeSrv & PhpSrv & PwshSrv --> WaitReady[Bounded HTTP Readiness Verification]
    
    WaitReady --> ShellDetect{Desktop Shell Detection}
    ShellDetect -->|pywebview Installed| Shell1[Tier 1: Python pywebview Shell]
    ShellDetect -->|Microsoft Edge Present| Shell2[Tier 2: Edge Standalone App Mode 1100x680]
    ShellDetect -->|Google Chrome Present| Shell3[Tier 3: Chrome Standalone App Mode 1100x680]
    ShellDetect -->|Standard Browser| Shell4[Tier 4: Default Browser Fallback]
    
    Shell1 & Shell2 & Shell3 & Shell4 --> ExitTrap[Window Close / Exit Signal]
    ExitTrap --> Cleanup[Clean Terminate Owned Server PID]
```

### 3.1 Ownership-Aware Port Selection & Process Management
- **Port Discovery**: Probes ports 8000 through 8010 sequentially. If an unrelated application occupies a port, the launcher selects the next available port rather than indiscriminately killing external processes.
- **PID Tracking**: Captures the exact Process ID (`$p.Id`) of the spawned server process.
- **Bounded Readiness Verification**: Tests the local HTTP socket for up to 15 seconds before opening the browser or desktop window, preventing launch against an unready server.
- **Targeted Cleanup**: Upon window exit or user termination, only the owned server PID is stopped. Unrelated host processes are never touched.

### 3.2 Local Server Runtime Hierarchy
The script searches system PATH for available web servers in descending order:
1. **Python**: `python -m http.server %PORT% --bind 127.0.0.1`
2. **Node.js**: `npx --yes serve -l tcp://127.0.0.1:%PORT% .`
3. **PHP CLI**: `php -S 127.0.0.1:%PORT%`
4. **PowerShell Fallback**: A custom, zero-dependency background HTTP server utilizing `System.Net.HttpListener`:
   ```powershell
   $listener = New-Object System.Net.HttpListener
   $listener.Prefixes.Add('http://127.0.0.1:' + $port + '/')
   $listener.Start()
   while ($listener.IsListening) {
       $ctx = $listener.GetContext()
       # Serves HTML, CSS, JS, JSON with proper Content-Type headers
   }
   ```

### 3.2 Desktop Window Hierarchy
Once the local server is listening, the window manager is selected:
- **Tier 1 (pywebview)**: Creates a dedicated OS window with native frame controls without browser chrome.
- **Tier 2 (Microsoft Edge App Mode)**: `start "" msedge.exe --app=http://127.0.0.1:8000 --window-size=1100,680`.
- **Tier 3 (Google Chrome App Mode)**: `start "" chrome.exe --app=http://127.0.0.1:8000 --window-size=1100,680`.
- **Tier 4 (System Default)**: Launches default browser via Windows shell association.

---

## 4. Cisco Packet Tracer Lab Alignment & Installer Architecture

Cisco Packet Tracer uses a proprietary XML/binary hybrid container (`.pkt`). Network topologies generated in specific builds frequently fail with XML parsing errors when opened across mismatched versions.

### 4.1 Target Specification
Coursework lab topologies within `rajghosh06-dev/Programming-Related` (such as `DistanceVector.pkt`) are strictly aligned to the validated build:
```javascript
export const COMPATIBLE_PKT_VERSION = "9.0.1.0858";
```

### 4.2 Interactive Source Selector (`/install-cisco-pkt-compatible`)
Because the 64-bit installer is ~295 MB and Cisco requires active NetAcad credentials and license acceptance, the `/install-cisco-pkt-compatible` command operates as an interactive source selector rather than an automated script generator:
1. **No Generated Script**: Does not generate `install-cisco-pkt-compatible.bat`.
2. **No Automated Destructive Actions**: Never removes, alters, or silently replaces existing installations.
3. **Dedicated Action Mode**: Activates `actionMode = "CISCO_PKT_COMPATIBLE"` in the terminal state machine.
4. **Dual Verified Sources**:
   - `[0] Official Cisco NetAcad`: Directs to `https://www.netacad.com/resources/lab-downloads?courseLang=en-US` where users authenticate and acquire build `9.0.1.0858`.
   - `[1] Google Drive Backup`: Directs to the maintained Google Drive backup repository containing the authentic installer and ZIP backup.
   - `[ESC] Cancel`: Aborts selection and restores prompt focus.

### 4.3 Verified Installer Architecture for Companion Commands
The other four commands generate standalone Windows batch scripts with hardened security standards:
- **`/install-cisco-pkt` (`install-cisco-pkt.bat`)**: Latest release user-assisted workflow. Performs non-destructive registry scans, guides the user to official NetAcad downloads, enforces Authenticode digital signature validation (`Cisco Systems`), checks product version metadata, and verifies post-install binary presence.
- **`/install-winget` (`install-winget.bat`)**: Health checks existing App Installer; resolves dynamic release assets from `microsoft/winget-cli` GitHub API; downloads native architecture dependencies (VCLibs & UI.Xaml 2.8); attempts user-session `Add-AppxPackage`; falls back to elevated DISM package provisioning and per-user family registration.
- **`/install-wt` (`install-wt.bat`)**: Validates `Microsoft.WindowsTerminal` AppX package; installs via `winget`; falls back to dynamic resolution of the latest stable versioned MSIX bundle from `microsoft/terminal` releases with Microsoft Authenticode verification.
- **`/install-pwsh` (`install-pwsh.bat`)**: 3-tier PowerShell 7 deployment (WinGet -> Silent MSI -> Portable ZIP). Dynamically resolves releases from `PowerShell/PowerShell`, verifies SHA-256 against official `hashes.sha256` (with UTF-16 LE parsing support), verifies Authenticode signature, and registers context menus while explicitly avoiding `ENABLE_PSREMOTING=1` for security hardening.

---

## 5. Unified Terminal Assistant Panel & UI Architecture

The interface mirrors the authentic Windows 11 Terminal with PowerShell 7 profile styling, unified into a single assistant panel surface:

- **Canvas**: Monospace `#0C0C0C` background, `#CCCCCC` body text, `#4EC9B0` accent highlights.
- **Custom Block Caret (`#customCaret`)**: Synchronized to an off-screen measuring span with sub-character tracking. When blurred, the caret shifts from a solid green block (`#13A10E`) to a persistent outline stroke.
- **Unified Assistant Panel (`#unifiedAssistantPanel`)**: One consolidated surface hosting:
  - **Header**: Displays context tag (`PATH SEARCH`, `COMMANDS`, `LOCAL CONTENT SEARCH`, `MATCH ACTIONS`) alongside matching item counters.
  - **Content**: 4-line fixed-height viewport (`max-height: 156px`) with internal scrolling, keyboard navigation (`Up`/`Down`/`Enter`/`Tab`/`Escape`), and ASCII badges (`[DIR]`, `[FILE]`, `[CMD]`).
  - **Footer**: Dynamic context-sensitive keyboard guidance (e.g. `[ENTER] Select`, `[TAB] Complete`, `[ESC] Dismiss`).
- **Context Action Modal**: Selecting an item presents numbered contextual actions (GitHub Tree/Blob, Raw Stream, Copy Path, Direct Download, or Cisco source selector).

---

## 6. CLI Authentication & Session Security Subsystem

A client-side security gate protects access to repository assets, administrative tooling, and live presence nodes.

### 6.1 Cryptographic Architecture
- **Internal Anonymous Auth + Per-Tab Persistence**: Uses Firebase Anonymous Authentication (`signInAnonymously`) configured strictly with `browserSessionPersistence` plus a duplicate-tab `BroadcastChannel` guard (`pr_tab_anon_uid_guard_v1`), ensuring each tab owns an isolated `auth.uid` while page reloads preserve the active grant and `/logout` reuses the anonymous identity without account churn.
- **Web Crypto PBKDF2-HMAC-SHA256**: Passwords are stretched client-side with native Web Crypto `PBKDF2-HMAC-SHA256` (`600,000` iterations, 16-byte CSPRNG per-user salt, unreadable 256-bit verifier stored at `/accounts/{profileId}/private/verifier`). Plaintext passwords are never stored in browser storage, RTDB, or logs.
- **Server-Verified Authorization Grants**: On login, Firebase RTDB Security Rules compare the proof submitted at `/authGrants/{anonUid}/proof` against the server-stored `verifier` at `/accounts/{profileId}/private/verifier` (see `KR-01`–`KR-03` in `docs/AUTH_GUIDE.md`; static proofs remain replayable until credential rotation or removal). Each grant under `/authGrants/{anonUid}` contains `profileId`, `authVersion`, `proof`, and `grantedAt` (3-hour server timestamp lifetime), while account `username` and `role` are stored under `/accounts/{profileId}/public`.
- **First-Time Password Initialization**: Approved users provisioned with a one-time 16-character temporary password (`mustChangePassword: true`) are forced to create and confirm a personal password (minimum 8 characters) before entering the terminal shell.

### 6.2 Hard 3-Hour Session Timeout & Instant Revocation
- Tab UI session markers live strictly within `sessionStorage` (`auth_user`, `auth_role`, `auth_uid`, `auth_profile_id`, `auth_login_time`).
- Both client countdown timers and Firebase RTDB rules (`authGrants/{uid}/grantedAt` vs `now <= grantedAt + 10800000`) enforce the **3-hour** (`10,800,000 ms`) session lifetime.
- Rotating a password (`/reset-password`), performing an admin reset (`/reset-user-pwd`), or removing an account (`/remove-user`) increments or removes `/accounts/{profileId}/public/authVersion`, invalidating all active peer sessions and grants immediately.

### 6.3 Strict Privacy & Zero-Email Identity Model
- No personal email addresses, synthetic email addresses (`@*.internal`), OAuth logins, or phone/SMS identifiers exist anywhere in the codebase or database.
- Administrator identities remain masked as generic labels (`Administrator` / `Admin`) in non-admin UI surfaces.
- Only exact approved usernames in the `/usernameMap` index are permitted to authenticate.

---

## 7. Multi-Device Real-Time Cloud Presence Engine

The terminal maintains bi-directional synchronization with Firebase Realtime Database to display live multi-device sessions and activity states.

### 7.1 Connection Lifecycle & Heartbeat
- Listens to `.info/connected` on Firebase RTDB.
- On connection, writes `/presence/{profileId}/{sessionId}` with current user identity, `writerUid` (the tab's anonymous `auth.uid`), window state, and server timestamp.
- Hooks `.onDisconnect().remove()` to clean up dead sessions immediately when tabs close or network connections drop.

### 7.2 Window Activity Introspection
- Dynamically binds to `window.focus`, `window.blur`, and `document.visibilitychange`.
- Focused active tabs update status to `"active"` (pulsing green indicator `#16c60c`).
- Background tabs or blurred windows switch state to `"idle"` (yellow indicator `#e5c07b`).
- Whitelisted peers not currently connected are dynamically listed as offline (`#e81123`).

---

## 8. Offline Local VFS Engine (/mount & /unmount)

The terminal integrates with the browser's File System Access API to enable 100% offline in-file text crawling without requiring server round-trips or API requests.

### 8.1 Mounting & Validation Pipeline (`/mount`)
1. User triggers `/mount` or clicks the `#localVfsBadge` in the terminal status bar.
2. If already mounted, displays current mount status without opening duplicate dialogs.
3. Invokes `window.showDirectoryPicker({ mode: "read" })` requesting read-only access.
4. **Repository Validation**:
   - Primary: Repository-marker validation confirms presence of `.repo-id` token file containing `{"signature": "pr-win11-vfs-token"}` (static marker token, non-cryptographic).
   - Structural Fallback: Verifies presence of at least two primary coursework directories (`1st-Year`, `2nd-Year`, `3rd-Year`). Note: this fallback checks folder structure only and does not provide cryptographic authenticity or tamper resistance.
5. **Persistence**: Caches the directory handle in IndexedDB (`pr_local_vfs_db`) for session persistence across page reloads.
6. **Status Indication**: Updates `#localVfsBadge` to `Local VFS: Mounted` with a green indicator dot.

### 8.2 In-File Deep Grep Search (`$<query>`)
- Once mounted, queries prefixed with `$` crawl local source files (`.c`, `.cpp`, `.java`, `.py`, `.html`, `.css`, `.js`, etc.) completely client-side.
- Matches are rendered in the Unified Assistant Panel showing file paths, matched line numbers, and text snippets.
- Pressing `Enter` opens contextual match actions (`[1] View File (cat)`, `[2] Jump & Browse (cd + ls)`, `[3] Copy Content`, `[ESC] Back`).

### 8.3 Safe Detachment (`/unmount`)
- Clears the global `window.__localVfsHandle`.
- Purges persisted handles from IndexedDB.
- Safely closes active grep result viewports.
- Resets status bar badge to `Local VFS: Disconnected`.
- User local files on disk remain completely unmodified.
- Safe to invoke repeatedly.
