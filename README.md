<div align="center">

# Windows 11 Terminal — Web Explorer
### Authentic PowerShell 7.6.9 Client & Dynamic Repository Indexer

[![Windows Terminal Explorer](https://img.shields.io/badge/Web%20Explorer-Windows%20Terminal-0C0C0C?style=flat&logo=powershell&logoColor=3884FF)](https://rajghosh06-dev.github.io/Programming-Related/)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-0C0C0C?style=flat&logo=google-chrome&logoColor=white)](https://rajghosh06-dev.github.io/Programming-Related/)
[![PowerShell](https://img.shields.io/badge/PowerShell-7.6.9-5391FE?style=flat&logo=powershell&logoColor=white)](https://github.com/PowerShell/PowerShell)
[![Windows 11](https://img.shields.io/badge/Windows%2011-Terminal%20UI-0078D4?style=flat&logo=windows11&logoColor=white)](https://github.com/microsoft/terminal)
[![Vanilla JS](https://img.shields.io/badge/Vanilla-ES6%2B-F7DF1E?style=flat&logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg?style=flat)](LICENSE)

<p align="center">
  A high-performance, client-side Windows 11 Terminal emulator designed to explore, search, and manage 4,400+ coursework assets in <code>rajghosh06-dev/Programming-Related</code> with sub-millisecond autocomplete, rate-limit protected caching, and multi-tier polyglot standalone runners.
</p>

</div>

---

## Key Highlights

- **Authentic Windows 11 Terminal Aesthetics**: Pixel-perfect dark canvas (`#0C0C0C`), Cascadia Code monospace stack, persistent custom block caret (`#customCaret`) with blur outline persistence, and authentic directory table colorization (`#16C60C` headers, `#0037DA` folders).
- **Unified Terminal Assistant Panel (`@`, `/`, `$`)**: One cohesive, dark Windows Terminal-styled assistant panel featuring context tags (`PATH SEARCH`, `COMMANDS`, `LOCAL CONTENT SEARCH`), 4-line scrollable suggestion viewport, and context-specific footer keyboard shortcuts.
- **Context-Aware Actions**:
  - **Files**: `[1] GitHub Blob` | `[2] Raw Stream` | `[3] Copy to Clipboard` | `[4] Direct Download`.
  - **Directories**: `[1] GitHub Tree` | `[2] In-Terminal Browse (ls)` | `[3] Copy Path`.
- **Local VFS & In-File Content Search (`/mount`, `$`)**: Mount local repository clones via the File System Access API for 100% offline text crawling (deep grep). Detach cleanly with `/unmount`. Unmounted searches guide users to mount or download `clone-index.bat`.
- **Persistent Caching Engine**: 24-hour TTL in `localStorage` with atomic `sessionStorage` fallback. Refetch guard enforces a 6-request quota per browser tab session on `/re-fetch`.
- **Multi-OS Standalone Launchers (`/serve`)**: Launches the terminal as a borderless native app on Windows (ZIP package distributed through Google Drive), Ubuntu/Debian (`.sh`), and Fedora/Arch (`.sh`). The Windows launcher (`launch-terminal.bat` inside the ZIP and repository root) enforces ownership-aware port allocation (ports 8000-8010), exact PID tracking, and socket readiness checks.
- **Administrative Tooling**: Built-in automated installers and interactive source tooling:
  - `/install-cisco-pkt-compatible`: Interactive download-source selector for lab build `9.0.1.0858` (NetAcad official downloads & Google Drive backup; does not generate an installer script).
  - `/install-cisco-pkt`: Generates `install-cisco-pkt.bat` for latest Cisco Packet Tracer release via a verified, user-assisted workflow.
  - `/install-winget`: Generates `install-winget.bat` for Windows Package Manager with architecture-aware dependencies and DISM provisioning fallback.
  - `/install-wt`: Generates `install-wt.bat` for Microsoft Windows Terminal with dynamic official MSIX fallback and Authenticode verification.
  - `/install-pwsh`: Generates `install-pwsh.bat` for PowerShell 7 with official SHA-256 hash validation, Explorer context menus, and portable ZIP fallback.

---

## System Architecture

```mermaid
flowchart TD
    User(["Browser Client"]) --> Indexer["api.js: RepositoryIndexer"]
    Indexer -->|"Check Cache"| LocalStorage["localStorage 24h TTL"]
    LocalStorage -->|"Cache Hit"| Init["terminal.js: Boot Terminal"]
    LocalStorage -->|"Cache Miss"| GitTreesAPI["GitHub Git Trees API (recursive=1)"]
    GitTreesAPI -->|"Store & Stamp"| LocalStorage
    Init --> AuthGate{"auth.js: Authenticated?"}
    AuthGate -->|"No"| LoginScreen["Render Login Gate"]
    AuthGate -->|"Yes"| TermUI["PowerShell 7.6.9 Terminal CLI"]
    TermUI -->|"@ Search"| FuzzySearch["Fuzzy Auto-complete & Tree Jump"]
    TermUI -->|"/ Commands"| SlashCmd["Admin & Local Slash Commands"]
    TermUI -->|"cd / ls / cat"| VFSEngine["VFS & GitHub Raw Stream"]
    TermUI -->|"Presence & Heartbeat"| FirebaseRTDB[("Firebase Realtime Database")]
```

For deeper architectural details, cache lifecycle analysis, desktop shell detection hierarchies, and Cisco Packet Tracer registry mechanics, refer to [ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Command Reference Matrix

| Command | Syntax | Scope & Description |
|:---|:---|:---|
| **Search Files/Dirs** | `@<query>` | Real-time path autocomplete with `[DIR]` and `[FILE]` tagging |
| **Grep Offline** | `$<query>` | Generates `clone-index.bat` for local deep grep in `tmp\txt-idx` |
| **Local Launcher** | `/serve` | Interactive multi-OS launcher modal (Windows, Ubuntu, Fedora) |
| **Select Lab Packet Tracer** | `/install-cisco-pkt-compatible` | Interactive source selector for lab build `9.0.1.0858` (NetAcad / GDrive) |
| **Install/Update Packet Tracer** | `/install-cisco-pkt` | Verified installer workflow for latest Cisco Packet Tracer release |
| **Install/Repair Winget** | `/install-winget` | Automated winget repair & DISM provisioning fallback |
| **Install Windows Terminal** | `/install-wt` | Installs or updates modern Windows Terminal (wt.exe) |
| **Install PowerShell 7** | `/install-pwsh` | 3-tier hardened installer for modern PowerShell 7 |
| **Inspect Cache** | `/cache` | Displays cached count, storage engine, TTL, and refetch quota |
| **Force Refetch** | `/re-fetch` | Refreshes repository tree from GitHub (max 6/tab session) |
| **Mount Local Folder** | `/mount` | Mounts local Programming-Related folder via File System Access API |
| **Unmount Local Folder** | `/unmount` | Detaches local folder and purges persistent IndexedDB handle |
| **Set Custom User** | `/set-user <name>` | Customizes simulated prompt username (saved to localStorage) |
| **Set Custom Drive** | `/set-drive <ltr>` | Customizes simulated prompt drive letter (saved to localStorage) |
| **Reset Prompt** | `/reset-prompt` | Generates a new default `DESKTOP-XXXXXXX` host identifier |
| **Clear Buffer** | `/clear` or `cls` | Clears output buffer and resets viewport scroll to top |
| **Help Reference** | `/help` or `help` | Outputs comprehensive terminal documentation |

For a full reference of keyboard interactions and advanced switches, consult [COMMANDS.md](docs/COMMANDS.md).

---

## Quickstart

### 1. Web Access
Navigate directly to the live GitHub Pages portal:
```plaintext
https://rajghosh06-dev.github.io/Programming-Related/
```

### 2. Standalone Desktop App (Windows)
1. Open the live web terminal at `https://rajghosh06-dev.github.io/Programming-Related/`.
2. Type `/serve` in the command prompt and press Enter.
3. Select `[1] Windows`.
4. Download the Windows launcher package (`launch-terminal.zip`) from Google Drive.
5. Extract `launch-terminal.zip`.
6. Open the extracted folder and run `launch-terminal.bat`.

The launcher baselines the host environment, starts a background local server on ports 8000-8010 with ownership-aware PID tracking, and launches an isolated desktop shell using pywebview, Edge App Mode, or Chrome App Mode (`1100x680`).

> [!NOTE]
> **Public Download Link**: The launcher ZIP is hosted publicly on Google Drive:
> [Google Drive Public Sharing Link](https://drive.google.com/file/d/1Phy6XOjjWxgqmG1dXiLjoDcp86U7eNFv/view?usp=sharing)
> Anyone with the link can view and download the package directly. If your browser does not initiate the automatic download upon selecting Option 1, use this public link as a manual fallback.

---

## Repository Structure (`gh-pages`)

```plaintext
├── index.html                  # Terminal canvas & semantic DOM shell
├── database.rules.json         # Firebase Realtime Database security rules
├── css/
│   └── style.css               # Windows 11 Terminal styling & animations
├── js/
│   ├── api.js                  # GitHub API tree fetcher & tiered storage cache
│   ├── auth.js                 # Anonymous Auth, PBKDF2-HMAC-SHA256 & account helpers
│   ├── firebase_config.js      # Firebase init & fail-closed emulator guards
│   ├── local_vfs.js            # File System Access API local repository mount
│   ├── presence.js             # Live heartbeat, revocation & presence popover
│   ├── terminal.js             # State machine, commands & script generators
│   └── app.js                  # Application bootstrap & auth/focus listeners
├── docs/
│   ├── ARCHITECTURE.md         # Detailed architectural documentation
│   ├── AUTH_GUIDE.md           # Password-verified Spark Auth & operator manual
│   ├── COMMANDS.md             # In-depth command & shortcut reference
│   └── INSTALLERS.md           # Installer verification & safety specification
├── launch-terminal.bat         # Standalone polyglot launcher (source/reference; distributed via GDrive ZIP in /serve)
├── clone-index.bat             # Offline deep grep repository cloner
├── .gitattributes              # Line-ending normalizations (CRLF/LF)
├── .gitignore                  # Development exclusions
├── LICENSE                     # MIT License
└── README.md                   # Project documentation & reference
```

---

## Documentation Suite

| Document | Focus Area |
|:---|:---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Zero-backend client indexing, 24-hr TTL cache engine, standalone desktop runner hierarchy, and Cisco Packet Tracer registry mechanics. |
| [docs/AUTH_GUIDE.md](docs/AUTH_GUIDE.md) | Firebase Spark-plan username/password (Anonymous Auth + PBKDF2-HMAC-SHA256) provisioning, rules, and operator workflow. |
| [docs/COMMANDS.md](docs/COMMANDS.md) | Comprehensive command matrix, `@` search syntax, `$` grep guards, PowerShell built-ins, auth/session tools, and installer dispatches. |
| [docs/INSTALLERS.md](docs/INSTALLERS.md) | Detailed installer script verification, Authenticode/SHA-256 checks, and `/install-cisco-pkt-compatible` policy. |

---

<div align="center">
  <sub>Maintained by <a href="https://github.com/rajghosh06-dev">Rishit Ghosh</a> • Built with Vanilla Web Standards • Licensed under MIT</sub>
</div>
