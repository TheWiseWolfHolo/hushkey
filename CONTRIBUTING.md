# Contributing to Hushkey

Thank you for considering a contribution to Hushkey. This project sits on a security boundary between AI agents and local credentials, so clarity, minimal surface area, and verifiable invariants matter more than feature count.

## Prerequisites

- **Node.js 24.7+** (bundled OpenSSL 3.5+ provides `argon2Sync`, `ML-KEM-1024`, and `ML-DSA-87` natively with zero external crypto packages)
- **Rust stable + `clippy`** (for `native/hushkey-window`)
- **Microsoft Edge or Google Chrome** (for Playwright headless window tests)

## Local Development Workflow

```powershell
# 1. Install dev dependencies (TypeScript + playwright-core)
npm ci

# 2. Type-check and compile TypeScript
npm run typecheck
npm run build

# 3. Run the full Node.js + Playwright browser test suite
$env:HUSHKEY_REQUIRE_BROWSER = '1'
npm test

# 4. Lint, test, and build the Rust native helper
npm run check:native
cargo test --manifest-path native/Cargo.toml
npm run build:native
```

Targeted test scripts are available for faster iteration:
- `npm run test:core`
- `npm run test:pqc`
- `npm run test:mcp`
- `npm run test:prompt`
- `npm run test:clients`
- `npm run test:http`
- `npm run test:hardening`
- `npm run test:doctor`
- `npm run test:cli`

### Pre-Commit Hook

Install the repository pre-commit hook to run builds, core tests, version parity checks, and Rust clippy/tests automatically before every commit:

```sh
cp scripts/hooks/pre-commit .git/hooks/pre-commit
chmod +x .git/hooks/pre-commit
```

On Windows, `scripts/install-local.ps1` copies this hook automatically.

## Architectural Invariants

Every pull request must preserve these contracts:

1. **WYSIWYG `RunInputs` (`src/runner.ts`, `assets/approve.html`, `test/prompt.test.mjs`)**
   - Every input that affects child execution (`command`, `argv`, `stdin`, `env`, `cwd`, `shell`) belongs to `RunInputs`.
   - Adding a new execution input requires displaying it in the approval window and asserting its visibility in `test/prompt.test.mjs` against `RUN_INPUT_KEYS`.

2. **Single Authorization Gate (`src/guard.ts`)**
   - `src/cli.ts` and `src/mcp.ts` must never bypass `src/guard.ts` to call raw vault deletion, rename, or guarded update primitives directly. Tests enforce this invariant.

3. **Strict Test Isolation**
   - Tests must set `HUSHKEY_HOME` to a fresh directory inside `os.tmpdir()` and default `HUSHKEY_AUTO_ANSWER=decline` (only explicitly isolated suites that exercise auto-approved flows—such as `test/doctor.test.mjs`, which still runs under its own temporary `HUSHKEY_HOME`—override it to `approve`).
   - Never touch the developer's real vault (`%LOCALAPPDATA%\hushkey`, `~/Library/Application Support/hushkey`, or `~/.local/share/hushkey`) or system credential store entries outside the isolated test home.

4. **Version Parity**
   - `package.json` (`version`) and `native/Cargo.toml` (`[package] version`) must always match. (`src/version.ts` reads `package.json` dynamically.)

5. **Cross-Platform Rust Hygiene (`native/`)**
   - Keep Windows-only Win32 helpers gated with `#[cfg(windows)]` (or `#[cfg(any(windows, test))]` for pure helper functions covered by unit tests) so `cargo clippy --manifest-path native/Cargo.toml --all-targets -- -D warnings` stays warning-free across platforms.

6. **Zero External Cryptography**
   - Do not introduce third-party crypto npm packages or Rust crypto crates when Node.js 24.7+ native `node:crypto` (OpenSSL 3.5+) provides the primitive.

## Pull Request Guidelines

- Use conventional commit prefixes: `feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`, `perf:`, `ci:`.
- Include tests for every bug fix, security invariant, or new behavior.
- For UI changes under `assets/`, verify both light and dark themes and both English (`en-US`) and Simplified Chinese (`zh-CN`) locales.
- Run `npm run typecheck`, `HUSHKEY_REQUIRE_BROWSER=1 npm test`, `npm run check:native`, and `cargo test --manifest-path native/Cargo.toml` before opening a PR.
- Security issues must be reported privately via [SECURITY.md](SECURITY.md), not via pull requests or public issues.
