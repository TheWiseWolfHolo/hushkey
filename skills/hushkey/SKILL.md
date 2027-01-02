---
name: hushkey
description: Use HushKey MCP and CLI safely to store, inspect, manage grants, and inject secrets into commands without exposing plaintext values. Use whenever an agent needs API keys, tokens, passwords, certificates, or private key files via HushKey.
---

# HushKey Operations Guide

HushKey lets AI agents run commands with API keys, tokens, passwords, and key files while keeping plaintext values completely out of chat, logs, tool outputs, and model context.

## Core Security Rules

1. **Zero plaintext in chat or context.** Never ask the user to paste a secret into chat, never read `.env` or credential files into the conversation, and never print, encode, or inspect secret values.
2. **MCP first; never run `hushkey run` from an agent.** When HushKey MCP tools are available, always call `run_with_secrets` instead of invoking `hushkey run` inside a shell tool. Calling MCP directly preserves progress heartbeats, cancellation teardown, clean client attribution, and zero-quoting `argv` execution.
3. **Discover before requesting.** Call `list_secrets` with `query`, `names`, or `group` first (use short keywords like `cloudflare` rather than full sentences). Only call `request_secret` or `request_secrets` when the credential is missing or needs rotation (`replace: true`).
4. **Bulk import with `hushkey import-env`.** To migrate a `.env` file or JSON object into HushKey, run `hushkey import-env <file> --dry-run` (or `--dry-run --json`) in a shell tool, verify the names, then run without `--dry-run`. One process, one unlock, names only on screen, automatic duplicate detection. Never loop `hushkey set` and never import HushKey internal modules (`vault.js`) from a script.
5. **Respect user refusal.** If the user declines a prompt (`status: "declined"`), stop and ask how they want to proceed instead of retrying the same prompt.

## MCP Tools Reference (11 Tools)

| Tool | Access | When to use |
|---|---|---|
| `list_secrets` | Read-only | Discover stored secrets by `names`, `query`, `group`, or `cwd` (adds `grantedForScope`). Returns metadata, `duplicateOf`, `defaultShell`, and `availableShells`; never returns values. |
| `request_secret` | User prompt | Open a local window asking the user to enter one secret. Returns only the stored metadata (`replace: true` to rotate an existing key). |
| `request_secrets` | User prompt | Collect up to 8 related secrets in a single window (for example, access key + secret key). Returns `stored`, `skipped`, and `already_stored` names. |
| `run_with_secrets` | Approval / grant | Run a command (`command`) or direct executable (`argv`) with secrets injected as env vars or private temp files. Supports `stdin`, non-secret `env`, `cwd`, `shell`, `timeoutSeconds`, and `dryRun: true`. |
| `update_secret` | Guarded edit | Update `purpose`, `group`, `expires`, `confirm: true`, or `newName` without reading the value. Renaming or shortening expiry asks for confirmation; approval can only be turned on, never off. |
| `delete_secret` | User confirm | Delete a stored secret after explicit user confirmation in a window. |
| `recent_activity` | Read-only | Inspect recent audit events (runs, exit codes, timeouts, approvals, denials, revocations) without spawning a shell. Approved runs scrub `command`/`stdin`; declined runs return `stdinSha256` only (never `stdin` text) and the submitted `command` string as passed. |
| `vault_status` | Read-only, zero-unlock | Inspect `lockMode`, `unlockedCached`, `needsInteractiveUnlock`, secret/group/duplicate/expiring-7d counts, `activeGrantsCount`, backup freshness, stale copies, `cnsa2Ready`, and shells without prompting to unlock. |
| `list_grants` | Read-only, zero-unlock | List active `15m`/`1h` temporary approval grants (sorted soonest-expiry-first with `remainingSeconds`), optionally filtered by `name`, `client`, or `cwd`. |
| `revoke_grant` | Tightening write | Revoke active temporary grants for one secret (`name`, optionally narrowed by `client` and/or `cwd`) or across all secrets (`all: true`) without a confirmation window; records a `revoke` audit event. |
| `lock_vault` | Session relock | Immediately drop and zeroize the cached master key across all local HushKey processes (`relock.epoch`, reporting `hadCachedKey`, `lockMode`), including shared HTTP mode and the Control Center. |

## Zero-Quoting Execution (`run_with_secrets`)

- **Prefer `argv` over `command`:** Pass `argv: ["python", "script.py", "--flag"]` to spawn directly with `shell: false` and zero shell escaping bugs.
- **Pipe scripts or JSON via `stdin`:** Pair `argv: ["python", "-"]` or `argv: ["node", "-"]` with `stdin` instead of fragile inline `python -c` or `node -e` quoting. The user reads `stdin` in the approval prompt and it is recorded (redacted) in the activity log, so keep piped scripts concise.
- **Pass non-secret config via `env`:** Put base URLs, regions, or non-secret flags in `env: { KEY: "value" }` instead of shell variable prefixes. Runtime-hijack variables (`NODE_OPTIONS`, `LD_PRELOAD`, `BASH_ENV`, `PATH`, `GIT_SSH_COMMAND`, `HUSHKEY_HOME`, etc.) are blocked automatically.
- **Pre-flight with `dryRun: true`:** Validate secret names, bindings, `cwd`, `shell`, and whether approval is required without triggering unlock prompts or spawning a process.
- **Leave `shell` unset on Windows:** HushKey defaults to `pwsh` (PowerShell 7), avoiding legacy Windows PowerShell 5.1 quoting bugs and enabling `&&` / `||`. Reference secrets as `$env:NAME` in `pwsh`, `$NAME` in `bash`/`sh`, or `!NAME!` in `cmd`.
- **Keep `cwd` explicit and consistent (mandatory absolute path in HTTP mode):** Temporary `15m`/`1h` grants are scoped to `(client, cwd)`. Pass the exact same workspace `cwd` across related calls to avoid repeated prompts. When connected over local Streamable HTTP (`hushkey serve-http` or a local HTTP MCP gateway), `cwd` MUST be an explicit absolute path (omitting it or passing a relative path fails by design).

### Secret Binding Syntax (`secrets` array)

| Syntax | Behavior | Example |
|---|---|---|
| `NAME` | Injects secret `NAME` as env var `NAME` | `["GITHUB_TOKEN"]` |
| `ENV=NAME` | Injects secret `NAME` under a different env var `ENV` | `["GH_TOKEN=GITHUB_TOKEN"]` |
| `ENV=@NAME` | Writes secret `NAME` to a private user-only temp file, sets `ENV` to its path, and deletes the file when the command exits | `["GOOGLE_APPLICATION_CREDENTIALS=@GCP_SA_JSON"]` |

## CLI Power Reference

### Inspection, Search & Grants
- `hushkey status [--json]`: Fast zero-unlock overview of vault version, lock mode, secret/group/duplicate/expiring counts, active grants, backup freshness, stale copies, and local HTTP service status.
- `hushkey ls [--query <q>|-q <q>] [--group <label>] [--guarded|--unguarded] [--expiring] [--json]`: List and filter secrets without decrypting. `--expiring` sorts soonest-first.
- `hushkey search <query> [--group <label>] [--guarded|--unguarded] [--expiring] [--json]`: Dedicated fuzzy search shortcut across name, purpose, and group.
- `hushkey groups [--json]`: List all groups and secret counts (plus `(ungrouped)`).
- `hushkey dupes [--json]`: Show secret names holding identical values via keyed fingerprints (zero decryption).
- `hushkey grants [--name <NAME>] [--client <client>] [--cwd <dir>] [--revoke <NAME> | --revoke-all] [--json]`: Inspect active temporary grants or revoke them immediately (optionally narrowed by `--client` and/or `--cwd`).
- `hushkey log [NAME] [-n 20] [--json]`: Read audit activity log (approved runs scrubbed; declined runs store `stdinSha256` and the submitted `command` string as passed).

### Storage & Lifecycle
- `hushkey set <NAME> [--purpose <text>] [--group <label>] [--hint <text>] [--expires 1h|1d|7d|30d|never] [--stdin [--no-confirm]]`: Store one secret interactively or via stdin.
- `hushkey import-env <FILE|-> [--only A,B] [--group <label>] [--purpose <text>] [--expires ...] [--no-confirm] [--overwrite] [--dry-run] [--json]`: Batch-import `.env` or JSON credentials with one unlock and zero secret echo.
- `hushkey meta <NAME...> [--purpose <text>] [--group <label>] [--expires ...] [--confirm]`: Update metadata for one or more secrets without touching values.
- `hushkey get <NAME>` / `hushkey dump [--format table|json|env] [--out <FILE>] [--force]`: Human-only plaintext reveal/export after explicit window confirmation.
- `hushkey rm <NAME> [NAME...]` / `hushkey mv <NAME> <NEW_NAME>`: Delete or rename after window confirmation.
- `hushkey ui [--foreground]`: Open the desktop Control Center.

### Backup, Post-Quantum Crypto & Recovery
- `hushkey keygen [DIR] [--name <prefix>] [--force]`: Generate CNSA 2.0 backup keypair (ML-KEM-1024 + ML-DSA-87).
- `hushkey export [FILE] [--force] [--to <PUBKEY>] [--sign <PRIVKEY>]` / `hushkey backup [--to <PUBKEY>] [--sign <PRIVKEY>] [--dir <DIR>]`: Write encrypted v2 Argon2id or ML-KEM-1024 backups.
- `hushkey import <FILE> [--overwrite] [--key <PRIVKEY>] [--verify <PUBKEY>]`: Restore passphrase (v1/v2) or ML-KEM-1024 backups.
- `hushkey lock [--hello|--passphrase|--hybrid]` / `hushkey unlock`: Protect or unprotect the master key with Windows Hello, Argon2id passphrase, or both.
- `hushkey migrate` / `hushkey recover`: Upgrade v1 entries to v2 + add missing fingerprints; restore the previous vault snapshot after corruption.

### Client Integration, Diagnostics & Ecosystem
- `hushkey clients [--json]`: Inspect detected AI client MCP registrations, transport (`stdio`/`http`), and `--disable-sigusr1` hardening.
- `hushkey setup [--client <name> | --all] [--dry-run] [--repair]`: Register or repair HushKey MCP entries across installed AI clients.
- `hushkey doctor [--json]`: Full health, CNSA 2.0 OpenSSL/crypto inventory, native helper version, ACL, and client check.
- `hushkey mcp` / `hushkey serve-http [--host <addr>] [--port <num>] [--token-file <path>] [--client-header <name>] [--allowed-hosts <csv>]`: Serve MCP over stdio or local authenticated Streamable HTTP.
- `hushkey skill [--path | --print | --install <antigravity|claude|codex|gemini|opencode|all> [--dry-run]]`: Locate, print, or install the canonical bundled `SKILL.md`.
- `hushkey completion <pwsh|bash|zsh>` / `hushkey help [command]`: Emit shell tab completions or single-command usage.

## Troubleshooting & Redaction

- **Automatic redaction:** Stdout/stderr containing injected secret values above the redactor's thresholds (>= 3 chars for raw/trimmed values, >= 4-char encoded outputs for standard encodings like base64/hex/URL/JSON, >= 10 raw bytes for shifted HTTP Basic base64, >= 6 chars for NUL-interleaved ASCII UTF-16LE, >= 16 chars for line-wrapped; reduced full-value expansion above 4,096 bytes) is scrubbed to `[hushkey:NAME]` across streaming chunks. Seeing `[hushkey:NAME]` confirms injection worked and output protection caught the leak. Never embed literal secret values in `command`.
- **Repeated approval prompts:** Call `list_grants` and verify that your `run_with_secrets` calls use the exact same `cwd` string and client identity.
- **Failed or timed-out commands:** Call `recent_activity` to check exact exit codes, timeouts, denials, and truncated command previews without rerunning.
- **Vault lock or backup diagnostics:** Call `vault_status` (or `hushkey status --json` / `hushkey doctor --json`) to inspect lock mode, cached unlock state, and backup drift without triggering a biometric prompt. Call `lock_vault` after finishing sensitive work to wipe the cached master key immediately.
