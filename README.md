<p align="center">
  <img src="assets/icon-64.png" width="64" height="64" alt="Hushkey icon">
</p>

<h1 align="center">hushkey</h1>

<p align="center">
  <strong>Let AI agents use your secrets without ever seeing them.</strong><br>
  A native local prompt collects the credential, an encrypted local vault stores it, and commands receive it only as environment variables or temporary files after you approve the exact command.
</p>

<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111113.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.7-111113.svg" alt="Node.js 24.7+">
  <img src="https://img.shields.io/badge/MCP-11%20tools-111113.svg" alt="11 MCP tools">
  <img src="https://img.shields.io/badge/crypto-CNSA%202.0%20%2F%20PQC-D93E14.svg" alt="CNSA 2.0 / PQC">
</p>

---

When an AI coding agent (Claude Code, Codex, OpenCode, Cursor, Gemini CLI, Zed, and others) needs an API key, token, or private key file, it calls Hushkey over MCP instead of asking you to paste secrets into chat.

1. **Collect outside the chat.** Hushkey opens a local window on your screen. You paste or generate the secret; the encrypted vault stores it and returns only the secret name to the agent.
2. **Approve the exact execution.** When the agent calls `run_with_secrets`, Hushkey displays the complete command (or direct `argv`), piped `stdin`, extra `env`, variable mappings, working directory, and shell. Every place the injected secret is referenced is highlighted.
3. **Inject and redact.** After you approve (once, for 15m/1h scoped to client + working directory, or always), Hushkey injects the secret into the child process and redacts raw and encoded secret forms from stdout/stderr before returning output to the agent.

<p align="center">
  <img src="docs/prompt-light.png" width="380" alt="Hushkey secret prompt window">
  <img src="docs/approve-light.png" width="440" alt="Hushkey command approval window">
</p>

<p align="center">
  <img src="docs/manager-dark.png" width="840" alt="Hushkey Monolith Control Center - Secrets view">
</p>

<p align="center">
  <img src="docs/activity-dark.png" width="840" alt="Hushkey Monolith Control Center - Activity Log view">
</p>

## Why Hushkey

- **Secrets stay out of prompts, chat history, and model API payloads.** Model providers, gateways, and context transcripts see secret names, commands, and redacted outputs (within the redaction thresholds documented in [SECURITY.md](SECURITY.md)).
- **WYSIWYG approval (`RunInputs`).** Every execution input (`command`, `argv`, `stdin`, `env`, `cwd`, `shell`) lives in a single TypeScript type shared by the process launcher and the approval window. Adding a new input without rendering it in the prompt fails compilation and browser tests.
- **Single authorization gate (`src/guard.ts`).** Destructive or security-sensitive changes (deleting, renaming, shortening expiry, overwriting from stdin/files, or exporting to a public key) always require explicit confirmation in a window, regardless of `confirm`. MCP `update_secret` can only turn "Ask before use" on; turning it off requires explicit human action (choosing **Always** in an approval window, toggling it in `hushkey ui`, or passing `--no-confirm` on local CLI storage commands).
- **Zero-dependency CNSA 2.0 cryptography.** Built directly on Node.js 24.7+ native `node:crypto` (OpenSSL 3.5+): per-entry `HKDF-SHA-512` + `AES-256-GCM` with AAD v3, `Argon2id` passphrase and hybrid locks, and `ML-KEM-1024` / `ML-DSA-87` post-quantum backups.
- **Native Windows craft, cross-platform core.** Ships a lightweight Rust `hushkey-window` helper (`tao` + `wry` WebView2) with DWM chrome sync, Windows Hello context banner, system tray host, and Win32 clipboard isolation, while falling back cleanly to Edge/Chrome app windows on macOS and Linux.

## Architecture & Security Model

```text
AI Agent (Claude Code / Codex / OpenCode / ...)
   │  MCP over STDIO (`hushkey mcp`) or authenticated HTTP (`hushkey serve-http`)
   ▼
Hushkey MCP Server (`src/mcp.ts`) ──► Guard (`src/guard.ts`) ──► Vault v2 (`src/vault.ts` + OS Keyring)
   │                                                                   │
   │  127.0.0.1 ephemeral server (single-use 256-bit URL token         │ per-entry HKDF-SHA-512
   │  passed on stdin + 256-bit X-Hushkey-Session header)              │ + AES-256-GCM + AAD v3
   ▼                                                                   ▼
Native Window (`hushkey-window`)  ──► Approved RunInputs ──► Runner (`src/runner.ts`) ──► 18-Family Scrubber (`src/scrub.ts`)
```

Key design mechanisms enforced by code and automated tests:

- **Loopback dialog isolation**: Every prompt binds a fresh `127.0.0.1` server, validates `Host`, burns a 256-bit single-use path token on first load (a second load immediately cancels the session as declined), and requires a separate 256-bit `X-Hushkey-Session` header on every POST. `hushkey-window` receives the URL via `stdin` (never argv), enforces exact-URL loopback navigation, disables devtools/new windows, and exits automatically if the parent process dies. Running MCP servers call `pinAssets()` at startup so disk edits cannot mutate active prompt templates.
- **Anti-spoofing & click safety**: Approval prompts enforce a **450 ms arming latch** before Allow activates. Overflowing `command`, `stdin`, or `env` blocks keep Allow disabled until scrolled to the bottom. Invisible Unicode control characters (bidi overrides, zero-width spaces) render as red `U+XXXX` tags with default focus on Decline. Runtime-hijack variables (`NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `BASH_ENV`, `PATH`, `GIT_SSH_COMMAND`, `GIT_CONFIG_*`, `NODE_TLS_REJECT_UNAUTHORIZED`, `HUSHKEY_*`, etc.) are rejected in both secret bindings and `env`.
- **Vault v2 (`cnsa2-sym-v1`) & AAD v3**: Each secret gets a fresh 32-byte salt and a per-entry key derived via `HKDF-SHA-512` (`info = "hushkey-entry-v2:<NAME>"`), encrypted with `AES-256-GCM`. AAD v3 binds secret name, `confirm`, `expiresAt`, up to 16 `(client, cwd)` temporary grants, and salt into the authentication tag. Keyed `HMAC-SHA-256` fingerprints detect duplicate values without decrypting. Atomic fsync writes preserve `vault.json.prev` for `hushkey recover`.
- **Master key lock modes & memory zeroization**: Master keys live in the OS credential store (`@napi-rs/keyring`, service `hushkey`) and support three optional lock modes:
  - `hushkey lock` / `--hello` (`hello-v2`): Windows Hello RSA-2048 signature + `HKDF-SHA-512` (hardware/biometric local protection; classical RSA-2048).
  - `hushkey lock --passphrase` (`passphrase`): `Argon2id` (64 MiB, 3 passes, 1 lane) + `HKDF-SHA-512` + `AES-256-GCM` (CNSA 2.0 symmetric).
  - `hushkey lock --hybrid` (`hybrid`): Windows Hello + `Argon2id` combined via `HKDF-SHA-512` (both factors required).
  - Unlocked keys remain in memory on a **15-minute sliding idle window with a 60-minute hard cap** (or fixed duration via `HUSHKEY_HELLO_MINUTES`), zeroized on timer expiry or immediately via `lock_vault` / **Relock**.
- **18-family streaming redactor**: Redacts raw and trimmed secrets of **3+ characters** plus encoded forms across arbitrary chunk boundaries, with family-specific thresholds: base64, unpadded base64, base64url, lowercase/uppercase/colon hex, upper/lower URL percent-encoding and form `+`, JSON / Python `\uXXXX` / PowerShell-Go HTML-safe / .NET escapes, XML/HTML entities, and shell quoting (**>= 4-character encoded form**), byte-aligned embedded base64 (**>= 10 raw bytes**, for HTTP `Basic` headers and encoded JSON), NUL-interleaved ASCII UTF-16LE output (**>= 6 characters**), line/space-wrapped forms (**>= 16 characters**), and embedded URL passwords, truncating oversized output to **20,000 head + 80,000 tail UTF-16 code units per stream**. (1–2 character secrets are skipped for **raw** redaction to avoid corrupting normal output, though encoded forms of 4+ chars still redact; values over 4,096 bytes reduce full-value encoding expansion.)
- **Private file bindings & clipboard protection**: `ENV=@NAME` writes secrets into an isolated temp directory with NTFS per-user ACLs (`icacls /reset /L`, inheritance removed) or `0600` on POSIX and deletes it immediately on exit. Copying a secret in Control Center on Windows excludes it from Win+V clipboard history and cloud sync, clearing it after 30 seconds only if its sequence number and SHA-256 still match.

## Platform Support

| Platform | Tier | Capabilities |
|---|---|---|
| **Windows 10 / 11 (x64)** | Tier 1 (Full Native) | Native Rust `hushkey-window.exe` (WebView2, Win11 DWM rounded corners & dark/light border sync), Windows Hello (`hello-v2` / `hybrid`) with floating context banner, Win32 system tray (`--tray` / `--stop-tray`) + sign-in autostart, isolated Win32 clipboard, NTFS ACL hardening, `pwsh` default shell |
| **macOS (Apple Silicon / Intel)** | Tier 2 (CLI + Browser Fallback) | Full CLI, MCP (STDIO & HTTP), Vault v2, macOS Keychain via `@napi-rs/keyring`, `passphrase` lock (`Argon2id`), `ML-KEM-1024`/`ML-DSA-87` backups, `sh` default shell, POSIX `0600` temp files, Edge/Chrome app-window fallback (optional local Rust build via `cargo build --release`) |
| **Linux (x64 / arm64)** | Tier 2 (CLI + Browser Fallback) | Full CLI, MCP (STDIO & HTTP), Vault v2, Secret Service (`libsecret`) via `@napi-rs/keyring`, `passphrase` lock (`Argon2id`), `ML-KEM-1024`/`ML-DSA-87` backups, `sh` default shell, POSIX `0600` temp files, Chrome/Edge app-window fallback |

Requires **Node.js 24.7+** (bundled OpenSSL 3.5+ provides native `argon2Sync`, `ML-KEM-1024`, and `ML-DSA-87`).

## Installation

### Option 1: Prebuilt Windows Release (No Rust Required)

1. Download `hushkey-v1.1.0-windows-x64.zip` and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/TheWiseWolfHolo/hushkey/releases).
2. Verify the checksum:
   ```powershell
   Get-FileHash .\hushkey-v1.1.0-windows-x64.zip -Algorithm SHA256
   Get-Content .\SHA256SUMS.txt
   ```
3. Extract to `%LOCALAPPDATA%\Programs\Hushkey` and link the CLI globally:
   ```powershell
   Set-Location "$env:LOCALAPPDATA\Programs\Hushkey"
   npm link --omit=dev
   hushkey doctor
   ```

> **Windows SmartScreen notice:** `hushkey-window.exe` is currently unsigned (no Authenticode certificate). Windows Defender SmartScreen may warn on first launch. Verify `SHA256SUMS.txt` before running, or build `native/` from source below.

### Option 2: Build and Install from Source (Windows)

Requires Node.js 24.7+ and Rust stable (`rustup`):

```powershell
git clone https://github.com/TheWiseWolfHolo/hushkey.git
Set-Location hushkey
npm ci

# Builds TypeScript + Rust native helper, runs the full test suite (including headless browser tests),
# installs to %LOCALAPPDATA%\Programs\Hushkey, creates Start Menu shortcut & pre-commit hook, and runs `hushkey doctor`.
npm run install:local
```

Optional installer flags:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-local.ps1 `
  -InstallDir "$env:LOCALAPPDATA\Programs\Hushkey" `
  -DesktopShortcut `
  -EnableAutostart `
  -CleanRustTarget
```

If you install under a non-profile drive or shared folder whose parent grants `Authenticated Users: Modify`, pass the same `-InstallDir` to the ACL hardening script afterward:

```powershell
pwsh -NoProfile -File scripts/harden-install-acl.ps1 -InstallDir "C:\Tools\Hushkey" -Apply
# Add -AdminOnly to also remove write permission from your non-elevated account.
```

### Option 3: npm / macOS & Linux

```sh
# Install globally from npm (once published)
npm install -g hushkey

# Or install from source
git clone https://github.com/TheWiseWolfHolo/hushkey.git
cd hushkey
npm ci
npm run build
npm link
hushkey doctor
```

## Connecting AI Agents

Hushkey inspects and configures **15 AI coding clients** automatically across JSON (`mcpServers`), OpenCode (`mcp`), Zed JSONC (`context_servers`), and Codex/Grok TOML (`[mcp_servers.hushkey]`). Existing files are backed up to `.bak` before any write, and Node STDIO entries include `--disable-sigusr1` to block same-user debugger attachment (plus `tool_timeout_sec = 600` for TOML clients):

```sh
hushkey clients                     # Inspect detected clients, transport (stdio/http), and hardening
hushkey setup --all --dry-run       # Preview registrations and repairs without writing
hushkey setup --all                 # Register hushkey MCP in all detected clients
hushkey setup --all --repair        # Also fix stale paths or missing --disable-sigusr1 flags
hushkey setup --client claude-code  # Configure a single client
hushkey skill --install all         # Install the canonical agent SKILL.md into detected clients
```

Supported client configs: **Claude Code**, **Claude Desktop**, **Codex**, **Gemini CLI**, **Antigravity**, **Antigravity CLI**, **Grok**, **Devin**, **Cursor**, **Windsurf**, **OpenCode**, **Kiro**, **Cline**, **Zed**, and **Qwen Code**. Client attribution also normalizes **DeepSeek Harness** (`dsh`) and **Mistral Vibe** (`vibe`).

### Shared Local HTTP MCP Mode (`hushkey serve-http`)

If you run multiple agents behind a local HTTP MCP gateway, Hushkey can serve stateless Streamable HTTP on loopback with a mandatory bearer token:

```sh
export HUSHKEY_HTTP_TOKEN="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))")"
node --disable-sigusr1 "$(which hushkey)" serve-http --host 127.0.0.1 --port 18488
```

`serve-http` fails closed without a token (`HUSHKEY_HTTP_TOKEN`, `--token-file`, or `HUSHKEY_HTTP_TOKEN_FILE`), rejects any non-empty `Origin` header, enforces DNS-rebinding `Host` allowlists, requires an explicit absolute `cwd` on `run_with_secrets`, and exposes read-only `/healthz` plus loopback-only authenticated `/admin/shutdown`.

## Native Windows Control Center & Tray

- **5-View Monolith Control Center (`hushkey ui`)**:
  - **Secrets**: Multi-word search (`Ctrl+F` / `/`), group sidebar, filter/sort popovers, side-by-side duplicate comparison modal, batch multi-select actions, right-hand inspector with CSPRNG secret generator, exclusive 30-second timed plaintext reveal (auto-hides on blur), and backend-only clipboard copy.
  - **Batch Import**: Drag-and-drop or paste `.env` / JSON with dry-run conflict & duplicate preview before writing.
  - **Activity Log**: 14 audit event types with `command` and `stdin` (truncated to 2,000 chars each; approved runs redact both before logging, while declined runs log `stdin` as SHA-256 only and record the submitted `command` string as passed), `cwd`, shell, approval, and exit status details.
  - **Security & Backup**: Switch lock modes (`hello-v2` / `passphrase` / `hybrid`), migrate v1 entries, clean stale vault copies, generate `ML-KEM-1024` / `ML-DSA-87` keypairs, and create or restore backups.
  - **Clients & Diagnostics**: Run `setup`, `doctor`, live HTTP service probe, and toggle silent sign-in tray autostart.
  - Press `Ctrl+K` anywhere for the command palette; theme (light/dark/auto) and language (EN/ZH) sync live to short prompts.
- **Native System Tray (`hushkey-window --tray` / `--stop-tray`)**: Pure Win32 tray host with single-instance mutex, `TaskbarCreated` Explorer-restart recovery, left-click to open/focus Control Center, and right-click menu to toggle silent sign-in autostart.
- **Windows Hello Context Banner**: Whenever Windows Hello is triggered, `hushkey-window hello` displays a compact floating banner positioned above the OS credential prompt stating which client and action requested the unlock.

## MCP Tools Reference (11 Tools)

| Tool | Access | Purpose |
|---|---|---|
| `list_secrets` | Read-only | Filter stored secrets by `names`, `query`, `group`, or `cwd` (adds `grantedForScope`). Returns metadata, `duplicateOf`, `defaultShell`, and `availableShells`. Never returns values. |
| `request_secret` | User prompt | Opens a local window to collect one secret (`replace: true` to rotate). Defaults to `expires: "never"`. |
| `request_secrets` | User prompt | Collects up to 8 related secrets in one window with an optional shared `group`. Empty inputs come back under `skipped`. |
| `run_with_secrets` | Approval / grant | Runs `command` (via shell) or direct `argv` (`shell: false`, zero escaping) with `NAME`, `ENV=NAME`, or `ENV=@NAME` bindings, optional `stdin`, non-secret `env`, `cwd`, `shell`, `timeoutSeconds`, and `dryRun: true`. |
| `update_secret` | Guarded write | Updates `purpose`, `group`, `expires`, `confirm: true`, or `newName` without reading the value. Renaming or shortening expiry prompts for confirmation; `confirm` can only be turned on. |
| `delete_secret` | User confirm | Deletes a secret after explicit confirmation in a window, regardless of `confirm`. |
| `recent_activity` | Read-only | Returns recent activity log entries (approved runs scrub `command`/`stdin`; declined runs return `stdinSha256` only—never `stdin` text—and the submitted `command` string as passed; optionally filtered by secret name). |
| `vault_status` | Read-only, zero-unlock | Reports `lockMode`, `unlockedCached`, `needsInteractiveUnlock`, secret/group/duplicate/expiring-7d counts, `activeGrantsCount`, backup freshness, stale copies, `cnsa2Ready`, and shells. |
| `list_grants` | Read-only, zero-unlock | Lists active `15m`/`1h` temporary grants sorted soonest-expiry-first with `remainingSeconds` (filterable by `name`, `client`, `cwd`). |
| `revoke_grant` | Tightening write | Immediately revokes active temporary grants for one secret (optionally narrowed by `client`/`cwd`) or all secrets (`all: true`) without prompting, recording a `revoke` audit event. |
| `lock_vault` | Session relock | Immediately wipes and zeroizes any cached master key in the running MCP server (`hadCachedKey`, `lockMode`). |

In `cmd`, reference injected secrets with `!NAME!` (delayed expansion), not `%NAME%`, so values containing `&` or `|` stay data.

## CLI Reference (32 Commands)

### Inspection, Search & Grants
```sh
hushkey status [--json]                                         # Fast zero-unlock overview of vault, grants, backups & HTTP service
hushkey ls [--query <q>|-q <q>] [--group <g>] [--guarded|--unguarded] [--expiring] [--json]
hushkey search <query> [--group <g>] [--guarded|--unguarded] [--expiring] [--json]
hushkey groups [--json]                                         # List groups and secret counts
hushkey dupes [--json]                                          # Find identical values via keyed fingerprints (zero decryption)
hushkey grants [--name <NAME>] [--revoke <NAME> | --revoke-all] [--json]
hushkey log [NAME] [-n 20] [--json]                             # Inspect activity history (approved runs scrubbed; declined runs store stdinSha256 + submitted command)
```

### Storage, Execution & Control Center
```sh
hushkey set <NAME> [--purpose <text>] [--group <g>] [--hint <text>] [--expires 1h|1d|7d|30d|never] [--stdin [--no-confirm]]
hushkey import-env <FILE|-> [--only A,B] [--group <g>] [--purpose <text>] [--expires ...] [--no-confirm] [--overwrite] [--dry-run] [--json]
hushkey meta <NAME> [--purpose <text>] [--group <g>] [--expires ...] [--confirm]
hushkey get <NAME>                                              # Human-only plaintext reveal after window confirmation
hushkey dump [--format table|json|env] [--out <FILE>] [--force] # Human-only plaintext dump/export after confirmation
hushkey rm <NAME> [NAME...]                                     # Delete one or more secrets after confirmation
hushkey mv <NAME> <NEW_NAME>                                    # Rename a secret after confirmation
hushkey run <NAME|ENV=NAME|ENV=@NAME>[,...] [--shell ...] [--raw] -- <command...>
hushkey ui [--foreground]                                       # Open the desktop Control Center (detached single-instance by default)
```

### Backup, Post-Quantum Crypto & Locking
```sh
hushkey keygen [DIR] [--name <prefix>] [--force]                # Generate CNSA 2.0 ML-KEM-1024 + ML-DSA-87 backup keypair
hushkey export [FILE] [--force] [--to <PUBKEY>] [--sign <PRIVKEY>]
hushkey backup [--to <PUBKEY>] [--sign <PRIVKEY>] [--dir <DIR>] # Timestamped backup to HUSHKEY_BACKUP_DIR or <dataDir>/backups
hushkey import <FILE> [--overwrite] [--key <PRIVKEY>] [--verify <PUBKEY>]
hushkey lock [--hello|--passphrase|--hybrid]                    # Lock master key with Windows Hello, Argon2id passphrase, or both
hushkey unlock                                                  # Remove master key lock
hushkey migrate                                                 # Upgrade legacy v1 entries to v2 and add missing fingerprints
hushkey recover                                                 # Restore vault.json.prev after corruption
```

### Clients, Servers & Ecosystem
```sh
hushkey clients [--json]                                        # Inspect detected AI client MCP configs and hardening
hushkey setup [--client <name> | --all] [--dry-run] [--repair]  # Register or repair MCP configs across 15 AI clients
hushkey doctor [--json]                                         # Vault health, CNSA 2.0 inventory, native version & ACL audit
hushkey mcp                                                     # Serve MCP over STDIO
hushkey serve-http [--host <addr>] [--port <num>] [--token-file <path>] [--client-header <name>] [--allowed-hosts <csv>]
hushkey skill [--print | --path | --install <antigravity|claude|codex|gemini|opencode|all> [--dry-run]]
hushkey completion <pwsh|bash|zsh>                              # Emit shell tab-completion script
hushkey help [command]                                          # General or per-command usage (every command also supports -h/--help)
```

## Backup & Device Migration

Copying `vault.json` alone will not work on another machine because its master key stays in the original OS credential store. Use encrypted backups:

```sh
# 1. Passphrase backup (v2 default: Argon2id + HKDF-SHA-512 + AES-256-GCM; import also reads v1 scrypt)
hushkey export ./hushkey-passphrase-backup.json
hushkey backup                                   # writes <backupDir>/hushkey-backup-<YYYYMMDD-HHMMSS>.json
hushkey import ./hushkey-passphrase-backup.json

# 2. Post-quantum asymmetric backup (FIPS 203 ML-KEM-1024 + optional FIPS 204 ML-DSA-87 signature)
hushkey keygen ./keys --name laptop
hushkey export ./hushkey-pqc-backup.json --to ./keys/laptop.pub.json --sign ./keys/laptop.key.json
hushkey import ./hushkey-pqc-backup.json --key ./keys/laptop.key.json --verify ./keys/laptop.pub.json
```

If you place a recipient public key at `<dataDir>/backup.pub.json` or set `HUSHKEY_BACKUP_PUBKEY`, `hushkey backup` encrypts to that public key without asking for a passphrase.

## What Hushkey Cannot Stop

Hushkey is a user-space local security layer, not an OS kernel or hardware enclave boundary. Key limits to understand before relying on it (full threat model in [SECURITY.md](SECURITY.md)):

- **Unlocked vault with same-user code execution**: Without a master key lock (`hushkey lock`), any program running as your OS user can read the OS keyring and decrypt `vault.json`. Enable `--hybrid` or `--passphrase` lock so decryption requires your explicit gesture or passphrase.
- **Active unlock cache window**: During the 15-minute sliding / 60-minute hard-cap unlock window, a same-user process with memory inspection privileges could read the cached key. `hushkey setup` adds `--disable-sigusr1` to block Node debugger attachment; call `lock_vault` or click **Relock** when done.
- **Lock recovery**: Resetting Windows Hello / TPM or losing your lock passphrase makes a locked vault unrecoverable without a backup. Export a backup before locking.
- **Custom transformations in output**: If an approved command deliberately reverses, splits, or obfuscates a secret before printing it, output redaction cannot catch it. Review commands before approving.
- **Whole-file rollback & detached processes**: AAD v3 authenticates control fields (`version`, `name`, `confirm`, `expiresAt`, `allows`, salt) inside `vault.json`, not descriptive `purpose`/`group` metadata or replacing the entire file with an older copy encrypted under the same master key (`hushkey doctor` flags stale copies). Background processes detached via `Start-Process` or `nohup` outlive command teardown and retain inherited env vars.

## Development & Contributing

```powershell
npm run typecheck                                               # Strict TypeScript check
npm run check:native                                            # Rust clippy (-D warnings)
cargo test --manifest-path native/Cargo.toml                    # Rust unit tests
$env:HUSHKEY_REQUIRE_BROWSER = '1'; npm test                    # Full JS + Playwright browser suite
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for architectural invariants (`RunInputs`, `guard.ts`, test vault isolation via `HUSHKEY_HOME`, and version parity) and [CHANGELOG.md](CHANGELOG.md) for release history.

## License

Released under the [MIT License](LICENSE).
