# Changelog

All notable changes to Hushkey are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-30

Initial public open-source release under the MIT license.

### Added

- **MCP Server (11 tools)** over STDIO (`hushkey mcp`) and authenticated local Streamable HTTP (`hushkey serve-http`):
  - Secret collection & discovery: `list_secrets`, `request_secret`, `request_secrets` (up to 8 secrets per window).
  - Controlled execution: `run_with_secrets` with `command` or zero-quoting `argv`, `stdin`, non-secret `env`, `ENV=NAME` aliasing, `ENV=@NAME` private temp-file binding, `dryRun` pre-flight validation, and progress heartbeats.
  - Lifecycle & governance: `update_secret`, `delete_secret`, `recent_activity`, `vault_status`, `list_grants`, `revoke_grant`, `lock_vault`.
- **Full CLI (32 commands)** with `--json` support, shell tab completion (`pwsh`, `bash`, `zsh`), and bundled `SKILL.md` installer (`hushkey skill --install`):
  - Vault inspection & search: `status`, `ls`, `search`, `groups`, `dupes`, `grants`, `log`.
  - Secret storage & lifecycle: `set`, `import-env` (`.env` / JSON batch import with single unlock), `meta`, `get`, `dump`, `rm`, `mv`, `run`, `ui`.
  - Cryptography, lock & backup: `keygen`, `export`, `backup`, `import`, `lock`, `unlock`, `migrate`, `recover`.
  - Ecosystem & diagnostics: `clients`, `setup` (15 AI clients across JSON, JSONC, and TOML with `.bak` backup and `--disable-sigusr1` hardening), `doctor`, `mcp`, `serve-http`, `skill`, `completion`, `help`.
- **Monolith Desktop Control Center (`hushkey ui`)**:
  - 5-view bilingual (English / Simplified Chinese) light/dark desktop workbench: **Secrets** (multi-term search, group rail, duplicate comparison modal, batch multi-select actions, CSPRNG secret generator, exclusive 30s timed plaintext reveal, and Windows clipboard isolation), **Batch Import**, **Activity Log** (14 event types with `command`/`stdin` up to 2,000 chars each—redacted on approved runs, `stdin` SHA-256 only plus submitted `command` on declined runs—and `cwd` inspector), **Security & Backup** (lock mode management, stale copy cleanup, PQC keygen, backup/restore), and **Clients & Diagnostics** (`setup`, `doctor`, live HTTP probe, silent tray autostart toggle).
  - Global `Ctrl+K` command palette.
- **Native Rust Window & Windows Integration (`native/`, `hushkey-window`)**:
  - Frameless `tao` + `wry` WebView2 helper with DWM rounded corners, dark/light chrome sync, zero-flicker cloaked reveal, multi-monitor window state persistence, strict loopback navigation guard, and non-polling parent-PID teardown.
  - Native Windows Hello helper (`hushkey-window hello`) with floating context banner positioned above the OS credential prompt.
  - Native Win32 system tray host (`--tray` / `--stop-tray`) with single-instance mutex, `TaskbarCreated` recovery, and sign-in autostart toggle.
  - Native Win32 clipboard helper (`clipboard-write` / `clipboard-clear`) excluding Win+V history and cloud clipboard sync with 30-second SHA-256 + sequence-number conditional clear.
  - Cross-platform POSIX process-liveness check (`kill(pid, 0)`) for macOS and Linux.
- **CNSA 2.0 Cryptography & Vault v2**:
  - Zero external crypto dependencies (Node.js 24.7+ OpenSSL 3.5+ native primitives).
  - Per-entry `HKDF-SHA-512` + `AES-256-GCM` with AAD v3 binding control fields (`version`, `name`, `confirm`, `expiresAt`, up to 16 `(client, cwd)` temporary approval grants, and salt).
  - Master key lock modes: Windows Hello (`hello-v2`), post-quantum `Argon2id` passphrase (`passphrase`), and dual-factor hybrid (`hybrid`), with 15-minute sliding / 60-minute hard-cap timer-driven memory zeroization.
  - Encrypted backups via `Argon2id` v2 or FIPS 203 `ML-KEM-1024` + optional FIPS 204 `ML-DSA-87` signature verification.
- **Hardening & Quality Assurance**:
  - Streaming 18-family output redactor with head/tail truncation (20,000 head + 80,000 tail UTF-16 code units per stream).
  - Single authorization gate (`src/guard.ts`) and WYSIWYG `RunInputs` contract verified by automated tests.
  - Full CI and release GitHub Actions workflows, security policy, and portable local installer defaulting to `%LOCALAPPDATA%\Programs\Hushkey`.
