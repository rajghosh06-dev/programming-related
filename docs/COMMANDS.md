# Command Reference & Syntax Guide

This document provides a comprehensive reference manual for all syntax operators, built-in PowerShell commands, and slash administrative automations supported by the **Windows 11 Terminal — Web Explorer**.

---

## 1. Quick Syntax Overview

| Prefix / Operator | Purpose | Example | Description |
|:---|:---|:---|:---|
| `@` | Real-Time Path Indexer | `@2nd-Year` | Opens real-time autocomplete suggestions with `[DIR]` and `[FILE]` badges. |
| `$` | In-File Grep Guard | `$malloc` | Safeguards GitHub API limits; generates `clone-index.bat` for local deep grep. |
| `/` | System & Admin Tooling | `/serve` | Executes terminal administrative tasks and automated multi-tier installer dispatchers. |
| *Standard* | PowerShell Shell Built-ins | `ls CN` | Standard shell emulation commands for navigation, inspection, and buffer control. |

---

## 2. Dynamic Repository Indexing (`@`)

Typing `@` followed by any search term triggers instantaneous client-side fuzzy path search across all 4,400+ repository assets.

```
PS D:\Projects\Programming-Related> @Queue
```

### Autocomplete Interface
- **4-Line Scrollable Frame**: Suggestions are bound to a compact 4-line viewport (`max-height: 140px`) to prevent prompt displacement.
- **Keyboard Navigation**:
  - `Arrow Up` / `Arrow Down`: Navigate through matched entries.
  - `Enter`: Select active item and launch contextual action menu.
  - `Tab`: Auto-complete the input prompt with the selected item path.
  - `Escape`: Dismiss the suggestion box.

### Contextual Action Menus
Selecting an entry opens an interactive action selector:

#### For Files (`[FILE]`):
1. `[1] GitHub Blob`: Opens the official GitHub file view in a new browser tab.
2. `[2] Raw Stream`: Opens the raw plain-text payload from `raw.githubusercontent.com`.
3. `[3] Copy Path`: Copies the repository-relative path to the system clipboard.
4. `[4] Direct Download`: Triggers immediate browser file download.

#### For Directories (`[DIR]`):
1. `[1] GitHub Tree`: Opens the directory tree on GitHub.
2. `[2] In-Terminal Browse (ls)`: Executes `ls <folder>` inside the terminal session.
3. `[3] Copy Path`: Copies folder path to clipboard.

---

## 3. In-File Grep Guard (`$`)

Searching inside 4,400+ files via web APIs would rapidly exhaust GitHub API quotas (60 requests/hr unauthenticated).

```
PS D:\Projects\Programming-Related> $pthread_create
```

### Grep Guard Behavior
1. Displays an explanatory security banner explaining rate-limit safeguards.
2. Automatically generates and downloads `clone-index.bat`.
3. `clone-index.bat` performs a shallow depth-1 clone of `rajghosh06-dev/Programming-Related` into a local directory (`tmp\txt-idx`) and prepares it for fast local recursive search using tools like `ripgrep`, `grep`, or Windows `findstr`.

---

## 4. Administrative & Maintenance Commands (`/`)

Administrative commands manage client caching, terminal persona, standalone server runtimes, and enterprise environment tooling.

### `/serve`
- **Description**: Opens the interactive multi-OS standalone desktop launcher menu.
- **Options**:
  - `[1] Windows (ZIP)`: Initiates Google Drive download of `launch-terminal.zip` containing `launch-terminal.bat` with 4-tier server/shell hierarchy.
  - `[2] Ubuntu / Debian (.sh)`: Generates standalone shell launcher with APT dependency resolution.
  - `[3] Fedora / Arch Linux (.sh)`: Generates standalone shell launcher with DNF/Pacman detection.
- **Syntax**: `/serve`

### `/install-cisco-pkt-compatible`
- **Description**: Opens an interactive source selector for obtaining Cisco Packet Tracer version `9.0.1.0858`, offering the official Cisco NetAcad download page and the maintained Google Drive backup folder.
- **Interaction Options**:
  - `[0] Official Cisco NetAcad`: Opens `https://www.netacad.com/resources/lab-downloads?courseLang=en-US` in a new browser tab.
  - `[1] Google Drive Backup`: Opens the maintained Google Drive backup folder (`https://drive.google.com/drive/folders/1dMXKnftWM1eCtRo2pAJkMBG7Cj34birR?usp=sharing`) containing the direct Windows installer and ZIP archive.
  - `[ESC] Cancel`: Closes the selection modal and returns to the normal terminal prompt.
- **Security & Operation Policy**:
  - This command does **not** generate an installer script (`.bat`).
  - This command does **not** initiate automatic downloads, installations, uninstalls, or version downgrades.
  - Users are responsible for selecting, downloading, and verifying the installer build `9.0.1.0858`.
  - Cisco NetAcad sign-in may be required to access official downloads and operate Packet Tracer.
- **Syntax**: `/install-cisco-pkt-compatible`

### `/install-cisco-pkt`
- **Description**: Downloads `install-cisco-pkt.bat`. Provides a verified, user-assisted installer workflow for the latest officially supported Cisco Packet Tracer release.
- **Workflow & Safeguards**:
  1. Requests UAC Administrator elevation for setup.
  2. Scans Windows Registry uninstall keys to detect and display any existing Packet Tracer installation without silently destroying user data.
  3. Directs the user to the official authenticated Cisco NetAcad download resource.
  4. Prompts the user to locate or supply the downloaded installer executable (or auto-detects recent installers in `%USERPROFILE%\Downloads`).
  5. Inspects the binary, verifies minimum file size (>50MB), validates the official Authenticode digital signature (`Cisco Systems`), and inspects ProductVersion metadata.
  6. Refuses execution of unverified or tampered binaries.
  7. Launches the verified setup and performs post-install binary verification for `PacketTracer.exe`.
- **Syntax**: `/install-cisco-pkt`

### `/install-winget`
- **Description**: Downloads `install-winget.bat`. Automated installer, repair, and upgrade tool for the Windows Package Manager (`winget.exe`).
- **Workflow & Safeguards**:
  1. Verifies existing `winget.exe` functionality and `Microsoft.DesktopAppInstaller` AppX package registration; triggers safe upgrade if already healthy.
  2. Activates the AppX Deployment Service (`AppXSvc`).
  3. Uses a unique GUID-based temporary directory (`%TEMP%\ProgrammingRelated\Installer\...`).
  4. Dynamically resolves native system architecture (`x64`, `arm64`, or `x86`).
  5. Retrieves the latest official `DesktopAppInstaller` `.msixbundle` and architecture-specific `Microsoft.VCLibs` and `Microsoft.UI.Xaml.2.8` prerequisites from official Microsoft endpoints.
  6. Deploys via `Add-AppxPackage` in the current interactive user session.
  7. If unprivileged AppX deployment fails, falls back to elevated DISM package provisioning (`dism.exe /Online /Add-ProvisionedAppxPackage`) followed by per-user registration (`Add-AppxPackage -RegisterByFamilyName`).
  8. Verifies client execution alias and App Installer package registration.
- **Syntax**: `/install-winget`

### `/install-wt`
- **Description**: Downloads `install-wt.bat`. Installs or updates Microsoft Windows Terminal (`wt.exe`).
- **Workflow & Safeguards**:
  1. Verifies existing Windows Terminal package registration; checks for updates if already healthy.
  2. **Tier 1 (WinGet)**: Attempts silent installation via `winget install --id Microsoft.WindowsTerminal`.
  3. **Tier 2 (Official MSIX Bundle)**: Dynamically resolves latest stable release metadata from `microsoft/terminal` via GitHub API, downloads the exact versioned `Microsoft.WindowsTerminal_<version>_8wekyb3d8bbwe.msixbundle`, verifies Microsoft Authenticode digital signature, and installs via `Add-AppxPackage`.
  4. Post-installation verification confirms package identity and `wt.exe` execution alias availability.
- **Syntax**: `/install-wt`

### `/install-pwsh`
- **Description**: Downloads `install-pwsh.bat`. 3-tier hardened installer and upgrader for modern PowerShell 7 (`pwsh.exe`).
- **Workflow & Safeguards**:
  1. Detects native operating system architecture (`x64`, `arm64`, or `x86`) and inspects any installed PowerShell 7 version.
  2. **Tier 1 (WinGet)**: Performs silent installation or upgrade via `winget install/upgrade --id Microsoft.PowerShell`.
  3. **Tier 2 (Official MSI)**: Dynamically queries `PowerShell/PowerShell/releases/latest`, downloads the architecture-specific MSI and official `hashes.sha256` manifest, verifies SHA-256 hash integrity (handling UTF-16 LE manifest decoding) and Authenticode signature, requests elevation, and executes silent MSI setup.
     > **Security Hardening**: `ENABLE_PSREMOTING=1` is explicitly omitted to prevent unexpected changes to WinRM listeners, services, and Windows Firewall rules.
  4. **Tier 3 (Portable ZIP Fallback)**: Downloads official portable ZIP, validates SHA-256 hash, extracts to user profile (`%LOCALAPPDATA%\Programs\PowerShell\7`), and registers in User PATH without duplicating existing entries.
  5. Directly executes the installed `pwsh.exe` to verify `$PSVersionTable.PSVersion` and architecture.
- **Syntax**: `/install-pwsh`

### `/cache`
- **Description**: Displays current cache telemetry, including total items indexed, storage engine (`localStorage`, `sessionStorage` fallback, or `None`), cache creation timestamp, elapsed age, TTL status, and remaining tab session refetch quota.
- **Syntax**: `/cache`

### `/re-fetch`
- **Description**: Forces a fresh repository tree retrieval from the GitHub Git Trees API, bypassing the existing cache.
- **Quota & Safety Safeguards**:
  1. Concurrency mutex blocks simultaneous overlapping refetches.
  2. Quota attempt is reserved and consumed upfront in `sessionStorage` before the network request begins (protecting against rapid retries on 403/429 errors).
  3. Managed per browser tab session (maximum 6 refetches).
  4. If the network call times out (12-second threshold) or hits rate limits, the existing cached repository index is strictly preserved and never destroyed.
  5. Stores tree in `localStorage` with atomic fallback to `sessionStorage` if quota is exceeded.
- **Syntax**: `/re-fetch`

### `/mount` / `/mount-vfs`
- **Description**: Opens the native directory picker via the File System Access API to mount or reattach the local `Programming-Related` repository folder.
- **Workflow & Safeguards**:
  1. If already mounted, displays the active folder name and exits without opening a duplicate picker.
  2. Validates folder identity by searching for the `.repo-id` token (`pr-win11-vfs-token`) or verifying coursework folders (`1st-Year`, `2nd-Year`, `3rd-Year`).
  3. Preserves read-only permission scope.
  4. Stores the folder handle in IndexedDB (`pr_local_vfs_db`) for session persistence across page reloads.
  5. Updates the status bar badge to `Local VFS: Mounted`.
  6. Enables 100% offline in-file deep grep search via `$ <pattern>`.
  7. Handles user cancellation (`AbortError`), unsupported browsers, and permission denial gracefully without breaking prompt state.
- **Syntax**: `/mount` or `/mount-vfs`

### `/unmount` / `/unmount-vfs`
- **Description**: Safely detaches the active local filesystem directory handle, purges persistent IndexedDB records (even if the in-memory handle was already null), closes active grep UI, and updates the status bar badge to disconnected.
- **Workflow & Safeguards**:
  1. Safe to call repeatedly without errors.
  2. Never deletes, moves, or alters any files in the user's actual local folder.
  3. Returns a truthful status confirmation.
- **Syntax**: `/unmount` or `/unmount-vfs`

### `/set-user <username>`
- **Description**: Customizes the user identity displayed in the simulated PowerShell prompt path (e.g., `PS C:\Users\<username>`). Stored persistently in `localStorage`.
- **Syntax**: `/set-user <name>`
- **Example**: `/set-user rishit`

### `/set-drive <letter>`
- **Description**: Changes the simulated root drive letter for the prompt path. Stored persistently in `localStorage`.
- **Syntax**: `/set-drive <letter>`
- **Example**: `/set-drive C`

### `/reset-prompt`
- **Description**: Generates a new random Windows setup device identifier (`DESKTOP-XXXXXXX`) and resets simulated drive path back to `D:`.
- **Syntax**: `/reset-prompt`

### `/reset-password` *(alias `/pass-reset`)*
- **Description**: Allows a signed-in user to change their personal password safely. Prompts for current password, new password (minimum 8 characters), and confirmation using masked input, verifies the current PBKDF2 proof, rotates the salt and verifier, clears `mustChangePassword`, increments `authVersion`, and immediately invalidates other active tabs/sessions for the same account.
- **Syntax**: `/reset-password` *(or `/pass-reset`)*

### `/logout`
- **Description**: Removes your active presence session (`/presence/{profileId}/{sessionId}`) and active RTDB grant (`/authGrants/{anonUid}`), clears local `sessionStorage`, retains the browser tab's reusable anonymous Firebase UID to avoid account churn, and returns to the authentication gate.
- **Syntax**: `/logout`

### `/help` or `help`
- **Description**: Outputs the comprehensive terminal command index and quickstart guide to the buffer.
- **Syntax**: `/help`

---

## 5. Authentication, Session & Administrative Commands

Operations requiring `ADMIN` privileges are enforced on the server by Firebase Realtime Database Security Rules under `/usernameMap`, `/accounts`, `/authGrants`, and `/presence`.

### `/users` (Admin Only)
- **Description**: Displays a formatted table of provisioned `/accounts/{profileId}/public` profiles (`PROFILE ID`, `USERNAME`, `ROLE`, `ONBOARDING` state `ACTIVE` vs `PENDING TEMP-PWD`, and live `PRESENCE`). Never displays passwords, salts, or verifiers.
- **Syntax**: `/users`

### `/reset-user-pwd <username>` (Admin Only)
- **Description**: Automatically generates a fresh 16-character one-time temporary password and random salt, derives a new PBKDF2-HMAC-SHA256 (`600,000` iterations) verifier, updates `/accounts/{profileId}/private` and `/accounts/{profileId}/public` (setting `mustChangePassword: true` and incrementing `authVersion`), clears prior `/presence/{profileId}`, and displays the one-time password once for private sharing. All prior active sessions for the target user are invalidated immediately.
- **Syntax**: `/reset-user-pwd <username>`
- **Example**: `/reset-user-pwd sample-user`

### `/add-user <username> [USER|ADMIN]` (Admin Only)
- **Description**: Automatically creates `/usernameMap/{usernameLower}` and `/accounts/{profileId}` with a CSPRNG salt, 600,000-iteration PBKDF2-HMAC-SHA256 verifier, `role` (`USER` by default or `ADMIN`), `authVersion: 1`, and `mustChangePassword: true`, displaying the generated 16-character one-time temporary password once for private sharing. No manual Firebase Console user creation is required.
- **Syntax**: `/add-user <username> [USER|ADMIN]`
- **Example**: `/add-user newpeer-dev`

### `/remove-user <username>` (Admin Only)
- **Description**: Permanently removes `/accounts/{profileId}`, `/usernameMap/{usernameLower}`, and `/presence/{profileId}` from Firebase Realtime Database, immediately revoking all authentication grants and sessions without requiring manual Firebase Console deletion.
- **Syntax**: `/remove-user <username>`
- **Example**: `/remove-user sample-user`

### `/sessions`
- **Description**: Inspects active presence sessions. Administrators see all provisioned accounts' sessions under `/presence`; ordinary users see only their own active sessions under `/presence/{profileId}`.
- **Syntax**: `/sessions`

### `/terminate <sessionId>`
- **Description**: Marks an active session as `terminated: true`. Administrators can terminate any existing session; ordinary users can terminate only their own sessions.
- **Syntax**: `/terminate <sessionId>`

### `/terminate-user <username>` (Admin Only)
- **Description**: Resolves the target user's `profileId` and sets `terminated: true` on all active sessions under `/presence/{profileId}`.
- **Syntax**: `/terminate-user <username>`

---

## 6. Standard PowerShell Built-in Commands

The terminal emulates classic PowerShell 7 console commands for direct folder traversal and buffer inspection.

### `ls` / `dir`
- **Description**: Renders an authentic formatted directory table with headers (`Mode`, `LastWriteTime`, `Length`, `Name`). Folders are rendered with authentic terminal blue (`#0037DA`) and files with white (`#CCCCCC`).
- **Syntax**: `ls [folder]` or `dir [folder]`
- **Examples**:
  - `ls`: Lists files in current root.
  - `ls 2nd-Year`: Lists files inside `2nd-Year`.
  - `dir CN/SocketProgramming`: Lists files inside socket programming directory.

### `cat` / `type`
- **Description**: Reads and displays preview contents of a specified file.
- **Syntax**: `cat <filepath>` or `type <filepath>`
- **Example**: `cat LICENSE`

### `cls` / `clear`
- **Description**: Clears the entire output buffer, resets screen history, and restores the viewport to the top.
- **Syntax**: `cls` or `clear`

### `repo` / `info` / `status`
- **Description**: Displays repository health, owner details, tracking branch, and current cache status.
- **Syntax**: `repo`
