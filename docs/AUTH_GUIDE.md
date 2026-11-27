# Zero-Email Username/Password Authentication & Operator Guide

This guide explains how **Programming-Related** authenticates approved users with **username and password only** on the free **Firebase Spark plan** (zero Cloud Functions, zero billing upgrades, zero personal or synthetic email addresses, and zero OAuth/phone providers).

---

## 1. Architecture Overview (No-Email Spark Design)

Rather than Firebase Email/Password authentication or synthetic `@*.internal` domains, authentication combines:

1. **Internal Firebase Anonymous Authentication (`signInAnonymously`)** configured with **`browserSessionPersistence`**, giving each browser tab an isolated ephemeral Firebase `auth.uid`.
2. **Duplicate-Tab Collision Guard (`BroadcastChannel`)**: A cloned browser tab detects live ownership of the same anonymous UID and detaches into a fresh anonymous session while preserving UID continuity across normal page reloads.
3. **Web Crypto `PBKDF2-HMAC-SHA256` (`600,000` iterations)** with a 16-byte per-user CSPRNG salt and 256-bit verifier (`verifier`) stored in Firebase RTDB under `/accounts/{profileId}/private`.
4. **Server-Enforced Authorization Grants (`/authGrants/{anonUid}`)**: When a user submits their password, the client derives the PBKDF2 proof and writes a grant request under `/authGrants/{anonUid}`. Firebase Realtime Database Security Rules verify on the server that:
   - The caller owns `anonUid` (`auth.uid === $uid`),
   - The target account exists in `/accounts/{profileId}`,
   - `proof` exactly matches the server-stored `verifier` (`/accounts/{profileId}/private/verifier`),
   - The grant's `authVersion` and active status match the account's public record, and
   - `grantedAt` equals server `now` (and expires strictly after **3 hours**, `10,800,000 ms`).

Unauthenticated or non-granted callers cannot read `/accounts/{profileId}/private`, list accounts, read `/presence`, or write protected paths.

---

## 2. Database Schema & Approved Initial Roster

- `/usernameMap/{usernameLower}` -> `{ profileId }` (for example `"u_<username>"`).
- `/accounts/{profileId}/public` -> `{ profileId, username, usernameLower, role, active, mustChangePassword, authVersion, salt, iterations }`.
- `/accounts/{profileId}/private` -> `{ verifier, prevProof }` *(never readable by clients; rules only validate writes and verify proofs server-side)*.
- `/authGrants/{anonUid}` -> `{ profileId, authVersion, proof, grantedAt }` *(`proof` is write-only / `.read: false`)*.
- `/presence/{profileId}/{sessionId}` -> `{ profileId, user, writerUid, sessionId, device, status, loginTime, terminated, lastActive }`.

### Production Account Schema Template

| Username | Profile ID | Role | Notes |
|---|---|---|---|
| `<project-owner-username>` | `u_<project-owner-username>` | `ADMIN` | Project Owner |
| `<team-member-username>` | `u_<team-member-username>` | `USER` | Approved member |

*(Test fixtures such as `admin-test` or `user-test` must **never** be seeded into production.)*

---

## 3. Firebase Console Prerequisites & Initial Seeding

1. Select Firebase project **`programming-related-web`**.
2. In **Authentication -> Sign-in method**, ensure:
   - **Anonymous** sign-in is **Enabled**.
   - **Email/Password**, Phone, OAuth, and self-service email sign-up are **Disabled**.
3. Publish `database.rules.json` under **Realtime Database -> Rules**.
4. Bootstrap the initial approved `/usernameMap` and `/accounts/{profileId}` records offline with unique CSPRNG salts, 600,000-iteration PBKDF2-HMAC-SHA256 verifiers, `mustChangePassword: true`, and `authVersion: 1` (never commit secrets or temporary passwords to Git).

---

## 4. User & Administrator Terminal Workflows

### First-Time Login & Forced Password Initialization
1. Enter `Username` and the one-time temporary password (keystrokes masked with `*`).
2. Because `mustChangePassword` is `true`, the terminal requires creating and confirming a personal password (`min 8 characters`).
3. `completeFirstTimeOnboarding` generates a fresh random salt, derives a new PBKDF2-HMAC-SHA256 (`600,000` iterations) verifier, updates the account and `/authGrants/{anonUid}` proof, flips `mustChangePassword` to `false`, and enters the shell.

### Changing Your Own Password (`/reset-password` or `/pass-reset`)
1. Run `/reset-password` (or alias `/pass-reset`).
2. Enter your current password, then enter and confirm your new personal password (minimum 8 characters).
3. The terminal verifies the current proof, rotates salt + verifier, increments `authVersion`, clears `mustChangePassword`, updates the active tab's grant, and immediately invalidates all other active tabs/sessions holding the prior `authVersion`.

### Automated Admin Commands (Zero Console Steps Needed)
- **`/users`**: Lists all accounts (`PROFILE ID`, `USERNAME`, `ROLE`, `ONBOARDING`, live `PRESENCE`). Never exposes passwords or verifiers.
- **`/add-user <username> [USER|ADMIN]`**: Generates a 16-character CSPRNG one-time temporary password and salt, derives the 600,000-iteration PBKDF2 verifier, creates `/usernameMap` + `/accounts/{profileId}` with `mustChangePassword: true`, and displays the one-time password once for private sharing.
- **`/reset-user-pwd <username>`**: Generates a fresh 16-character temporary password and salt, increments `authVersion`, sets `mustChangePassword: true`, removes active `/presence/{profileId}` entries, invalidates all active peer grants immediately, and prints the new one-time temporary password once.
- **`/remove-user <username>`**: Atomically deletes `/accounts/{profileId}` and `/usernameMap/{usernameLower}` and removes `/presence/{profileId}`. Access is revoked immediately with no manual Console deletion required.
- **`/logout`**: Deletes `/presence/{profileId}/{sessionId}` and `/authGrants/{anonUid}` and clears `sessionStorage` while retaining the reusable anonymous Firebase Auth UID to avoid anonymous user churn.

---

## 5. Documented Residual Limitations (Spark-Plan Trade-offs)

These architectural constraints apply whenever authentication verification runs purely inside Firebase Realtime Database Security Rules on the free Spark plan:

- **KR-01 (Static Proof Replay Window)**: Because RTDB rules verify `proof === verifier`, an attacker who extracts a user's `proof` (or derived verifier) via XSS or compromised browser memory can replay that static PBKDF2 proof to mint fresh `/authGrants` until the user changes/resets their password (rotating `verifier` and bumping `authVersion`) or the administrator removes the account. The 3-hour `grantedAt` window limits each individual grant's lifetime, **not** the lifetime of a stolen static proof against an unchanged verifier.
- **KR-02 (Pre-Login Salt & Account Lookup)**: Because the client must read `/usernameMap/{usernameLower}` and `/accounts/{profileId}/public` (`salt`, `iterations`, `authVersion`) after anonymous Firebase init to compute PBKDF2 before verifying the password, an anonymous caller who queries specific usernames can observe whether an individual username exists and read its public PBKDF2 parameters. Enumerating the full `/usernameMap` or `/accounts` root remains denied.
- **KR-03 (No Native Server Lockout Counter)**: Firebase RTDB Security Rules do not provide an atomic failed-attempt counter across failed writes without Cloud Functions; therefore, per-account failed-password rate limiting / lockout is not natively enforced server-side. Strong CSPRNG 16-character initial passwords and `600,000`-iteration PBKDF2-HMAC-SHA256 stretching mitigate offline guessing.
