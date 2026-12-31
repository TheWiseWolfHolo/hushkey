# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `1.1.x` | Yes |
| `< 1.1.0` | No |

## Security Model & Invariants

Hushkey keeps secret values out of AI agent context, chat logs, and model API traffic while giving the user explicit visibility and control over every command that uses a secret.

### 1. Zero Plaintext in Agent Context
- Secret values are collected in a local window (`request_secret`, `request_secrets`) or imported directly from disk (`hushkey import-env`), encrypted immediately, and never returned directly by MCP metadata tools. When commands run via `run_with_secrets`, values of at least 3 characters are redacted from stdout/stderr (see Section 6 for redaction limits).
- Read-only MCP tools (`list_secrets`, `vault_status`, `list_grants`, `recent_activity`) operate on metadata and keyed fingerprints only.
- Plaintext reveal (`hushkey get`, `hushkey dump`, and Control Center reveal/copy) is strictly local and never exposed over MCP.

### 2. WYSIWYG Command Approval (`RunInputs`)
- Every input that affects execution (`command`, `argv`, `stdin`, `env`, `cwd`, `shell`) is defined in a single TypeScript type (`RunInputs` in `src/runner.ts`). The process launcher accepts only `RunInputs`, and the approval window renders every field. Browser tests assert that every key in `RUN_INPUT_KEYS` is visible on screen.
- Approval windows enforce a **450 ms arming delay** before Allow becomes active so stray keystrokes cannot auto-approve a prompt.
- Overflowing `command`, `stdin`, or `env` panels lock Allow until scrolled to the bottom.
- Invisible Unicode control characters (bidi overrides, zero-width characters) are highlighted in red as explicit code points (`U+XXXX`), and focus defaults to Decline.
- Runtime-hijack and TLS-trust environment variables (`NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `BASH_ENV`, `PATH`, `NODE_PATH`, `GIT_SSH_COMMAND`, `GIT_CONFIG_*`, `NODE_TLS_REJECT_UNAUTHORIZED`, `SSLKEYLOGFILE`, `HUSHKEY_*`, and related loader variables) are blocked in both `secrets` bindings and non-secret `env`. `HUSHKEY_PASSPHRASE` and `HUSHKEY_HTTP_TOKEN` are stripped from child environments and added to the output redactor.

### 3. Single Authorization Gate (`src/guard.ts`)
- Both CLI and MCP route destructive and security-sensitive mutations through `src/guard.ts`.
- Deleting a secret, renaming it, shortening its lifetime (a delayed delete), overwriting an existing value from non-window input (`--stdin` / `import-env`), and exporting all secrets to a public key always require explicit window confirmation regardless of the secret's `confirm` setting.
- Metadata-only edits (`purpose`, `group`, longer expiry, turning `confirm` on) take effect and log without prompting. MCP `update_secret` can never disable `confirm`; turning `confirm` off requires explicit human action: selecting **Always** in a command approval dialog, toggling it inside `hushkey ui`, or passing `--no-confirm` on local CLI `set --stdin` / `import-env`.

### 4. Loopback Window Isolation
- Each dialog spawns an ephemeral `127.0.0.1` HTTP server that validates the exact `Host` header.
- The page URL carries a single-use 256-bit path token. Loading that URL a second time immediately terminates the session as declined.
- After initial load, every state-changing POST requires a separate 256-bit `X-Hushkey-Session` header and matching `Origin`.
- When using `hushkey-window`, the one-time URL is passed over `stdin` rather than command-line arguments. The WebView navigation handler permits only the exact initial loopback `origin + path + query` (plus `#hash`), denies new windows, disables devtools and browser reload/print shortcuts, and closes automatically if the parent process exits.
- Long-lived MCP servers call `pinAssets()` at startup so on-disk asset changes cannot alter approval pages for an already running session.

### 5. Vault v2 Cryptography & Master Key Locking
- Built exclusively on Node.js 24.7+ native `node:crypto` (OpenSSL 3.5+), with zero third-party cryptographic packages.
- **Vault v2 (`cnsa2-sym-v1`)**: Each secret entry has a fresh 32-byte random salt. A per-entry 256-bit key is derived from the master key via `HKDF-SHA-512` (`info = "hushkey-entry-v2:<NAME>"`) and encrypted with `AES-256-GCM`.
- **AAD v3**: Every entry binds its format version, secret name, `confirm` flag, `expiresAt`, all multi-slot temporary `allows` grants (up to 16 `(client, cwd)` slots), and entry salt into GCM Authenticated Additional Data. Tampering with these control fields in `vault.json` causes authentication failure; descriptive metadata (`purpose`, `group`) is outside AAD.
- **Keyed duplicate fingerprints**: Each entry stores an `HMAC-SHA-256` fingerprint derived from a master-key subkey, allowing duplicate detection without decrypting or exposing values to offline dictionary attacks.
- **Master key storage & lock modes**: The master key is stored in the OS credential manager (`@napi-rs/keyring`, service `hushkey`) and zeroized in memory when relocked or leaving scope:
  - `hello-v2`: Windows Hello RSA-2048 signature + `HKDF-SHA-512` + `AES-256-GCM` (hardware/biometric protection against silent same-user reads; classical RSA-2048).
  - `passphrase`: `Argon2id` (64 MiB, 3 passes, 1 lane) + `HKDF-SHA-512` + `AES-256-GCM` (CNSA 2.0 symmetric).
  - `hybrid`: Windows Hello signature combined with `Argon2id` passphrase via `HKDF-SHA-512` + `AES-256-GCM` (both factors required to unlock).
- **Unlock cache**: Unlocked sessions default to a 15-minute sliding idle window with a 60-minute hard cap (or a fixed cap via `HUSHKEY_HELLO_MINUTES`). A timer zeroizes the cached buffer on expiry without waiting for the next access.
- **Encrypted backups**:
  - Passphrase v2: `Argon2id` + `HKDF-SHA-512` + `AES-256-GCM` with full KDF header bound into AAD.
  - Post-quantum asymmetric (`cnsa2-pqc-v1`): FIPS 203 `ML-KEM-1024` encapsulation + `HKDF-SHA-512` + `AES-256-GCM`, with optional FIPS 204 `ML-DSA-87` signature verified strictly before decryption.

### 6. Streaming Redaction, Temp Files, Clipboard & Process Hardening
- **Output redaction (`src/scrub.ts`)**: Streaming chunk-safe redaction across 18 encoding families with explicit thresholds: raw and trimmed forms (**>= 3 characters**), CRLF/LF variants, base64, unpadded base64, base64url, lowercase/uppercase/colon hex, upper/lower URL percent-encoding and form `+`, JSON / Python ASCII `\uXXXX` / PowerShell-Go HTML-safe / .NET escapes, XML/HTML entities, and shell quoting (**>= 4-character encoded form**), byte-offset-shifted embedded base64 (**>= 10 raw bytes**, for HTTP Basic and encoded JSON payloads), NUL-interleaved ASCII UTF-16LE output (**>= 6 characters**), whitespace/line-wrapped encodings (**>= 16 characters**), URL password subvalues, and multi-line filtering, truncating oversized output to **20,000 head + 80,000 tail UTF-16 code units per stream**. 1–2 character values are skipped by raw redaction to avoid mangling ordinary command output (encoded forms of 4+ chars still match), and full values exceeding **4,096 bytes** skip heavy full-value encoding expansions.
- **Activity log redaction (`src/runner.ts`, `src/audit.ts`)**: Approved runs pass `command` and `stdin` through `scrub()` before logging. Declined runs record only the SHA-256 digest of `stdin` and record the submitted `command` string without running `scrub()` (never pass literal secret values inside `command`; always reference injected environment variables). For all events, `audit.ts` truncates logged `command` and `stdin` previews to 2,000 characters (appending `…`).
- **Private file bindings (`ENV=@NAME`)**: Written inside an isolated temp directory with NTFS ACL restricted to the current user (`icacls /reset /L`, inheritance removed) or `0600` on POSIX, and deleted immediately when the command exits. Plaintext exports, backups, and private keys tighten ACLs on the empty file before writing bytes (`writeFilePrivate`).
- **Process-tree teardown**: On timeout, interrupt, or MCP cancellation, Hushkey terminates the full child process tree and closes pending approval prompts.
- **Clipboard protection**: On Windows, `hushkey-window clipboard-write` sets `ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory = 0`, and `CanUploadToCloudClipboard = 0`, then spawns a conditional auto-clear helper that wipes the clipboard after 30 seconds only if its sequence number and SHA-256 digest still match.
- **Inspector hardening**: `hushkey setup` registers Node MCP servers with `--disable-sigusr1` to block same-user Node debugger attachment; `hushkey doctor` flags registrations missing this flag.
- **Streamable HTTP MCP (`hushkey serve-http`)**: Fails closed without a bearer token, compares tokens in constant time, rejects any non-empty `Origin` header, enforces a strict `Host` allowlist against DNS rebinding, requires explicit absolute `cwd` on `run_with_secrets`, creates a stateless server/transport per request, scopes cancellation to session/client, and restricts `/admin/shutdown` to loopback remote + loopback `Host` + bearer token.

## Threat Boundaries (What Hushkey Cannot Stop)

Hushkey is a local user-space defense layer, not an OS kernel or hardware enclave boundary. Be aware of these limits:

1. **Unlocked vault + same-user code execution**: When master key lock is disabled (`lockMode: "none"`), any process running under your OS user account can read the master key from the OS credential store and decrypt `vault.json`. Enable `hushkey lock --hybrid` or `hushkey lock --passphrase` to require user interaction before decryption.
2. **Active unlock window**: While a Hushkey process holds a cached unlocked master key (default 15m sliding / 60m hard cap), a privileged or same-user process with OS memory-inspection rights could inspect process memory. Use `--disable-sigusr1` (configured automatically by `hushkey setup`), shorten `HUSHKEY_HELLO_MINUTES`, or call `lock_vault` / click **Relock** after sensitive tasks.
3. **Lock recovery trade-off**: Resetting Windows Hello (OS reinstall, TPM clear, PIN recreation) or losing your lock passphrase makes a locked vault unrecoverable without a backup. Always keep an off-device backup (`hushkey backup` or `hushkey export`) before locking.
4. **Custom transformations in command output**: If an approved command deliberately transforms a secret before printing it (for example reversing characters, Caesar-shifting, or printing one character per line with delimiters), output redaction cannot recognize it. Inspect commands before clicking Allow.
5. **Whole-file vault rollback & unauthenticated descriptive fields**: AAD v3 authenticates control fields (`version`, `name`, `confirm`, `expiresAt`, `allows`, salt) inside `vault.json`, not descriptive `purpose`/`group` labels. A same-user attacker could also replace the entire `vault.json` with an older copy encrypted under the same master key (for example from a period when `confirm` was off) because local files lack a tamper-proof monotonic counter. Run `hushkey doctor` and remove stale copies once you have a current backup.
6. **Unsolicited Windows Hello prompts**: Because Windows Hello produces a deterministic signature over the same challenge, a malicious local program that tricks you into approving an unexpected Windows Hello prompt could obtain the wrapping signature. Hushkey shows a floating context banner above its own Windows Hello prompts; cancel any Hello prompt you did not initiate.
7. **Detached background processes**: If an approved command explicitly detaches a daemon (`Start-Process`, `nohup`, double-fork) that survives after the main command exits, that background process is outside Hushkey's process-tree tracking and retains inherited environment variables.
8. **Browser-fallback URL visibility**: When native `hushkey-window` is unavailable and Hushkey falls back to Edge/Chrome app mode, the one-time loopback URL is passed in browser command-line arguments. A same-user process racing the single-use load would trigger decline on the second load, or could act during the race window (a same-user process with that level of access already sits at the same privilege boundary as an unlocked keyring).
9. **Local activity log integrity**: `activity.jsonl` lives in your user data directory alongside `vault.json`. Because same-user software can modify it, treat it as operational history rather than tamper-evident forensic proof.
10. **Writable Windows install directories**: Installing under a Windows drive root that inherits `Authenticated Users: Modify` allows other local accounts to alter installed files. Install under `%LOCALAPPDATA%\Programs\Hushkey` (default) or run `scripts/harden-install-acl.ps1 -InstallDir "<your-install-dir>" -Apply` (`-AdminOnly` to also remove write rights from your own non-elevated account).

## Reporting a Vulnerability

Please **do not** report security vulnerabilities in public GitHub issues.

- Preferred: open a private [GitHub Security Advisory](https://github.com/TheWiseWolfHolo/hushkey/security/advisories/new).
- Include the affected component (CLI, MCP server, HTTP server, vault/crypto, redactor, or native `hushkey-window`), version (`hushkey --version`), OS and Node.js version, minimal reproduction steps, and security impact.
- Never include real credentials, tokens, or private keys in a report.

We aim to acknowledge valid reports within 72 hours and coordinate a fix and disclosure timeline before publishing details.
