# Installer Architecture & Remediation Reference

This document serves as the technical reference for the terminal command tooling, security baselines, and deployment architectures within `rajghosh06-dev/Programming-Related`.

---

## 1. Architectural Model & Boundary Separation

The repository maintains an explicit boundary between browser-based interactive source selection and client-side downloadable Windows automation scripts:

| Command | Category | Generated File | Execution Model |
|---|---|---|---|
| `/install-cisco-pkt-compatible` | **Interactive Source Selector** | *None* | In-browser modal panel routing to verified external sources |
| `/install-cisco-pkt` | **Downloadable Automation** | `install-cisco-pkt.bat` | User-assisted verified setup for latest Cisco release |
| `/install-winget` | **Downloadable Automation** | `install-winget.bat` | Architecture-aware App Installer engine with DISM fallback |
| `/install-wt` | **Downloadable Automation** | `install-wt.bat` | WinGet & dynamic official versioned MSIX bundle deployment |
| `/install-pwsh` | **Downloadable Automation** | `install-pwsh.bat` | 3-tier PowerShell 7 engine with SHA-256 manifest validation |

> [!IMPORTANT]
> The browser terminal does **not** install applications directly on the host machine. Commands generate downloadable scripts or open interactive modals. Software installation requires explicit user execution on Windows.

---

## 2. Command Specifications

### 2.1 `/install-cisco-pkt-compatible` — Interactive Source Selector

- **Target Build**: Cisco Packet Tracer `9.0.1.0858` (Windows 64-bit).
- **Core Purpose**: Enables students and lab participants to obtain the exact Packet Tracer build required by coursework topology files (`.pkt`), preventing unrecoverable XML serialization errors.
- **Operating Model**:
  - Activates terminal state `actionMode = "CISCO_PKT_COMPATIBLE"`.
  - Does **not** generate `install-cisco-pkt-compatible.bat`.
  - Does **not** perform automated silent uninstallation or downgrade.
  - Does **not** request UAC elevation.
- **Interactive Options**:
  - `[0] Official Cisco NetAcad`: Directs to `https://www.netacad.com/resources/lab-downloads?courseLang=en-US`. Requires valid NetAcad credentials.
  - `[1] Google Drive Backup`: Directs to the maintained Google Drive backup folder containing the direct installer and ZIP backup.
  - `[ESC] Cancel`: Aborts selection, closes the action panel, and restores terminal prompt focus.

---

### 2.2 `/install-cisco-pkt` — Latest Cisco Packet Tracer

- **Generated File**: `install-cisco-pkt.bat`
- **Administrator Elevation**: Required for installer execution (verified via `net session`).
- **Distribution Policy**:
  - Cisco Packet Tracer is proprietary software requiring Cisco NetAcad authentication.
  - Public unauthenticated mirrors and package managers (winget/choco) do not host authorized redistribution packages.
- **Execution Pipeline**:
  1. Inspects Windows Registry (`HKLM`, `HKLM\WOW6432Node`, `HKCU`) to inform the user of existing installations without performing silent uninstallation.
  2. Guides the user to the official NetAcad portal (`https://www.netacad.com/resources/lab-downloads?courseLang=en-US`).
  3. Prompts the user to locate the downloaded installer (or scans `%USERPROFILE%\Downloads`).
  4. Inspects the file, ensuring size exceeds 50 MB, validating official Cisco Authenticode digital signatures (`Get-AuthenticodeSignature`), and reading FileVersion/ProductVersion metadata.
  5. Refuses execution of invalid or tampered binaries.
  6. Executes the verified installer and performs post-install binary verification on `PacketTracer.exe`.

---

### 2.3 `/install-winget` — Microsoft Windows Package Manager

- **Generated File**: `install-winget.bat`
- **Administrator Elevation**: Requested only if falling back to system-wide DISM package provisioning.
- **Execution Pipeline**:
  1. Detects functional `winget.exe` and `Microsoft.DesktopAppInstaller` AppX package registration; performs an upgrade check if already healthy.
  2. Starts the AppX Deployment Service (`AppXSvc`).
  3. Uses a GUID-isolated temporary directory: `%TEMP%\ProgrammingRelated\Installer\winget_<guid>\`.
  4. Detects native operating system architecture (`x64`, `arm64`, or `x86`).
  5. Queries GitHub API (`https://api.github.com/repos/microsoft/winget-cli/releases/latest`) to locate the official `DesktopAppInstaller` `.msixbundle`.
  6. Downloads architecture-matched prerequisites:
     - `Microsoft.VCLibs` (x64 / arm64 / x86) from `aka.ms`
     - `Microsoft.UI.Xaml.2.8` (x64 / arm64 / x86) from `microsoft/microsoft-ui-xaml` releases
  7. **Engine 1**: Installs via `Add-AppxPackage` in the interactive user profile.
  8. **Engine 2 (Fallback)**: Elevates to execute `dism.exe /Online /Add-ProvisionedAppxPackage` with `/SkipLicense`, followed by per-user family registration (`Add-AppxPackage -RegisterByFamilyName`).
  9. Validates App Installer registration and client execution alias.

---

### 2.4 `/install-wt` — Microsoft Windows Terminal

- **Generated File**: `install-wt.bat`
- **Administrator Elevation**: Not required (AppX/WinGet deploy per-user).
- **Execution Pipeline**:
  1. Verifies existing `Microsoft.WindowsTerminal` AppX package; checks for updates if already healthy.
  2. **Tier 1 (WinGet)**: Attempts silent installation via `winget install --id Microsoft.WindowsTerminal`.
  3. **Tier 2 (Official MSIX Bundle Fallback)**:
     - Queries `https://api.github.com/repos/microsoft/terminal/releases/latest` to dynamically identify the exact versioned asset (`Microsoft.WindowsTerminal_<version>_8wekyb3d8bbwe.msixbundle`).
     - Downloads asset to a GUID-isolated temporary directory.
     - Validates Microsoft Authenticode digital signature (`Get-AuthenticodeSignature`).
     - Installs via `Add-AppxPackage`.
  4. Confirms package identity and PATH execution alias (`wt.exe`).

---

### 2.5 `/install-pwsh` — Modern PowerShell 7

- **Generated File**: `install-pwsh.bat`
- **Administrator Elevation**: Requested only for Tier 2 MSI execution (`msiexec.exe /i ...`).
- **Security Hardening**:
  - `ENABLE_PSREMOTING=1` is **omitted** from MSI arguments. Routine installation must not modify WinRM service status, configure network listeners, or modify Windows Firewall rules without explicit administrative intent.
- **Execution Pipeline**:
  1. Detects native system architecture (`x64`, `arm64`, or `x86`) and inspects any installed PowerShell 7 version.
  2. **Tier 1 (WinGet)**: Silent install or upgrade via `winget install/upgrade --id Microsoft.PowerShell`.
  3. **Tier 2 (Official MSI)**:
     - Queries `https://api.github.com/repos/PowerShell/PowerShell/releases/latest` for release assets.
     - Downloads `PowerShell-<version>-win-<arch>.msi` and `hashes.sha256`.
     - Extracts the expected SHA-256 hash (handling UTF-16 LE manifest decoding).
     - Computes downloaded file hash via `Get-FileHash -Algorithm SHA256` and enforces case-insensitive equality.
     - Verifies Microsoft Authenticode signature.
     - Executes `msiexec.exe /i pwsh.msi /qn /norestart ADD_EXPLORER_CONTEXT_MENU_OPENPOWERSHELL=1 REGISTER_MANIFEST=1`.
  4. **Tier 3 (Portable ZIP Fallback)**:
     - Downloads official portable ZIP matching architecture.
     - Validates SHA-256 against `hashes.sha256`.
     - Extracts to user directory `%LOCALAPPDATA%\Programs\PowerShell\7`.
     - Appends to User PATH environment variable without duplicating existing entries.
  5. Direct post-install verification executes `pwsh.exe` to inspect `$PSVersionTable.PSVersion`.

---

## 3. Launcher Synchronization & Runtime Safety

Both the standalone launcher script (`launch-terminal.bat`) and the in-terminal launcher generator (`generateWindowsLauncherScript()`) enforce robust runtime execution semantics:

1. **Runtime Error-Level Evaluation**:
   Uses `if errorlevel 1` and `if not errorlevel 1` checks to evaluate execution exit codes at runtime, eliminating CMD parse-time `%errorlevel%` bugs while preventing path-expansion issues in directory paths containing exclamation points (`!`).
2. **Ownership-Aware Port Discovery**:
   Scans ports 8000 through 8010 sequentially. If an external application occupies port 8000, the launcher automatically selects the next available port rather than indiscriminately killing unrelated host processes.
3. **Exact Server PID Tracking**:
   Captures the exact Process ID (`$p.Id`) of the spawned server background process. On exit, the launcher terminates only its own process, leaving all other system processes untouched.
4. **Bounded HTTP Readiness Check**:
   Verifies that `http://127.0.0.1:<PORT>` responds with HTTP 200 before launching desktop shells (pywebview, Edge App Mode, Chrome App Mode, or browser fallback).

```bat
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
```

This ensures accurate fallback execution, complete process isolation, and clean host management.
