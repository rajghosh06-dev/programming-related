# Windows Installers & Standalone Launchers

This document describes the Windows 10 and Windows 11 compatibility, integrity verification, and failure-handling behavior of the Programming-Related installers and standalone launchers.

## Windows 10 / 11 Support Matrix

| Tool / Script | Minimum OS Build | Architectures | Notes |
| :--- | :--- | :--- | :--- |
| `/install-winget` | Windows 10 1809 (Build `17763`) / Windows 11 | `x64`, `ARM64`, `x86` | Verifies `Microsoft.DesktopAppInstaller` and `winget --version`. |
| `/install-wt` | Windows 10 2004 (Build `19041`) / Windows 11 | `x64`, `ARM64`, `x86` | Rejects builds below `19041` with exit code `2`. |
| `/install-pwsh` | Windows 10 / Windows 11 | `x64`, `ARM64`, `x86` | Uses official GitHub release ZIP + `hashes.sha256` verification. |
| `launch-terminal.bat` (`/serve`) | Windows 10 / Windows 11 | `x64`, `ARM64`, `x86` | Binds exclusively to `127.0.0.1` (ports `8000–8010`). |
| `clone-index.bat` | Windows 10 / Windows 11 (with Git) | Any | Shallow-clones `main` (`--depth 1`) into `tmp\txt-idx` via staging dir. |

> **Windows 10 Lifecycle Note:** Standard Windows 10 Home/Pro editions reached end of support on **October 14, 2025** (except enrolled ESU or supported LTSC channels). Technical installability on Windows 10 builds meeting the minimum build threshold does not imply ongoing Microsoft OS security support.

## Integrity, Logging & Exit Codes

- **Logs:** `%LOCALAPPDATA%\ProgrammingRelated\Installer\Logs\`
- **Integrity:**
  - `/install-winget` and `/install-wt` verify Microsoft Authenticode signatures on `.msixbundle` fallbacks.
  - `/install-pwsh` requires an unambiguous `hashes.sha256` match before extracting to `%LOCALAPPDATA%\Programs\PowerShell\<version>` and updates only the **User** `PATH`.
- **Exit Codes:**
  - `0`: Success (new install, already current, updated, or repaired)
  - `1`: General installation failure
  - `2`: Unsupported OS / build
  - `3`: Unsupported architecture
  - `4`: Network / release asset failure
  - `5`: Integrity / SHA-256 / Authenticode signature failure
  - `7`: Post-install verification failure
