import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scryptSync } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Entry } from "@napi-rs/keyring";
import { record } from "./audit.js";
import { formatClientName } from "./clients.js";
import { ensurePrivateDir, isTransientFsError, removeFile, retryTransient, sleepSync, writeFileDurable, writeFilePrivate } from "./fsx.js";
import {
  createAndVerifyHello,
  forgetHelloKey,
  helloAvailable,
  helloVersion,
  resolveHelloLang,
  signWithHello,
  unwrapWithHello,
  wrapWithHello,
} from "./hello.js";
import {
  ARGON2_PARAMS,
  CRYPTO_SUITE,
  PQC_BACKUP_SUITE,
  deriveEntryKey,
  derivePassphraseKey,
  isHybridWrapped,
  isPassphraseWrapped,
  openPqcBackup,
  parseHybridChallenge,
  sealPqcBackup,
  unwrapWithHybrid,
  unwrapWithPassphrase,
  wrapWithHybrid,
  wrapWithPassphrase,
  zeroize,
  type PqcPrivateBundle,
  type PqcPublicBundle,
} from "./pqc.js";

export const EXPIRY_CHOICES = ["1h", "1d", "7d", "30d", "never"] as const;
export type Expiry = (typeof EXPIRY_CHOICES)[number];

const EXPIRY_MS: Record<Expiry, number | null> = {
  "1h": 3_600_000,
  "1d": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
  never: null,
};

export interface AllowGrant {
  until: string;
  client: string;
  cwd: string;
}

export interface SecretMeta {
  name: string;
  purpose?: string;
  /** Free-form label for telling similar secrets apart and filtering lists, e.g. "cloudflare". */
  group?: string;
  /** Other secrets that hold the same value, found by fingerprint without decrypting anything. */
  duplicateOf?: string[];
  client?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  lastUsedAt?: string;
  /** Ask the user before a command may use it. Entries stored before this field existed count as true. */
  confirm: boolean;
  /** Latest active time-bounded approval window expiry, if any. */
  allowedUntil?: string;
  /** Active time-bounded approval grants for this secret, if any. */
  grants?: AllowGrant[];
}

export interface VaultCryptoHeader {
  suite: typeof CRYPTO_SUITE;
  cipher: "aes-256-gcm";
  kdf: "hkdf-sha512";
  hash: "sha512";
}

const VAULT_V2_CRYPTO: VaultCryptoHeader = {
  suite: CRYPTO_SUITE,
  cipher: "aes-256-gcm",
  kdf: "hkdf-sha512",
  hash: "sha512",
};

const MAX_ALLOW_GRANTS = 16;

interface StoredEntry extends Omit<SecretMeta, "name" | "confirm" | "allowedUntil" | "grants" | "duplicateOf"> {
  confirm?: boolean;
  /** Keyed fingerprint of the value: equal values give equal fingerprints, and it says nothing else without the master key. */
  fp?: string;
  allow?: AllowGrant;
  allows?: AllowGrant[];
  aad?: 2 | 3;
  salt?: string;
  iv: string;
  tag: string;
  data: string;
}

interface VaultFile {
  version: 1 | 2;
  crypto?: VaultCryptoHeader;
  entries: Record<string, StoredEntry>;
}

export type LockMode = "none" | "hello-v1" | "hello-v2" | "passphrase" | "hybrid";
export type PassphraseProvider = (mode: "unlock", signal?: AbortSignal) => Promise<string | undefined>;

const KEYRING_SERVICE = "hushkey";
const KEYRING_ACCOUNT = "vault-master-key";
const MIN_LOCK_PASSPHRASE = 8;
const MAX_TIMEOUT_MS = 2_147_483_647;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function canonicalPath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync.native(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(canonicalPath(parent), basename(abs));
  }
}

export function dataDir(): string {
  if (process.env.HUSHKEY_HOME) return process.env.HUSHKEY_HOME;
  return defaultDataDir();
}

function ensureDataDir(): string {
  const dir = dataDir();
  ensurePrivateDir(dir);
  return dir;
}

/**
 * True only when `HUSHKEY_HOME` is explicitly set to a disposable directory strictly inside
 * `os.tmpdir()` and distinct from the real user vault (even if `USERPROFILE`, `LOCALAPPDATA`,
 * or `TEMP` are forged). Only there may the window program be swapped or a confirmation answer itself.
 */
export function isSideVault(): boolean {
  const home = process.env.HUSHKEY_HOME;
  if (!home) return false;
  const norm = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);
  const homeReal = norm(canonicalPath(home));
  const tmpReal = norm(canonicalPath(tmpdir()));
  const tmpPrefix = tmpReal.endsWith(sep) ? tmpReal : `${tmpReal}${sep}`;
  if (!homeReal.startsWith(tmpPrefix) || homeReal.length <= tmpPrefix.length) return false;
  if (homeReal === norm(canonicalPath(defaultDataDir()))) return false;
  if (process.platform === "win32") {
    let realHomeDir: string;
    try {
      realHomeDir = userInfo().homedir;
    } catch {
      return false;
    }
    const realDefaultWinVault = norm(canonicalPath(join(realHomeDir, "AppData", "Local", "hushkey")));
    const realWinPrefix = realDefaultWinVault.endsWith(sep) ? realDefaultWinVault : `${realDefaultWinVault}${sep}`;
    if (homeReal === realDefaultWinVault || homeReal.startsWith(realWinPrefix)) {
      return false;
    }
  }
  return true;
}

function defaultDataDir(): string {
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "hushkey");
  }
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "hushkey");
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "hushkey");
}

const vaultPath = () => join(dataDir(), "vault.json");
const lockPath = () => join(dataDir(), "vault.lock");
const prevPath = () => join(dataDir(), "vault.json.prev");
const relockEpochPath = () => join(dataDir(), "relock.epoch");
const runtimeStatePath = () => join(dataDir(), "runtime-state.json");

export interface RuntimeState {
  lockMode: LockMode;
  unlockedUntilMs: number | null;
  activeGrants: number;
  updatedAt: string;
}

export function normalizeScopeCwd(cwd: string): string {
  const full = resolve(cwd || ".");
  let resolved = full;
  try {
    resolved = realpathSync.native(full);
  } catch {
    resolved = full;
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Accepts `cf-token`, `cf token`, `CF_TOKEN`; returns the env-var-safe form or throws. */
export function normalizeName(raw: string): string {
  const name = raw.trim().replace(/[\s-]+/g, "_").toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) {
    throw new Error(`Invalid secret name "${raw}". Use letters, digits and underscores, starting with a letter.`);
  }
  return name;
}

export function expiryToDate(expiry: Expiry, from = Date.now()): string | null {
  const ms = EXPIRY_MS[expiry];
  return ms === null ? null : new Date(from + ms).toISOString();
}

function keyringEntry(): Entry {
  // HUSHKEY_HOME gives tests and side-by-side installs their own master key.
  const account = process.env.HUSHKEY_HOME ? `${KEYRING_ACCOUNT}:${process.env.HUSHKEY_HOME}` : KEYRING_ACCOUNT;
  return new Entry(KEYRING_SERVICE, account);
}

/** Thrown inside the vault lock when the master key needs an unlock gesture or passphrase first. */
class VaultLockedError extends Error {}

interface UnlockSession {
  home: string;
  promise: Promise<void>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

/**
 * The master key after unlock. By default it uses a 15-minute sliding idle window capped at 60 minutes;
 * when `HUSHKEY_HELLO_MINUTES` is explicitly set, that value is honored as a fixed hard cap.
 */
let unlocked:
  | {
      key: Buffer;
      unlockedAtMs: number;
      createdAt: number;
      lastUsedAt: number;
      expiresAt: number;
      hardCapAt: number;
      home: string;
      checkedEpochMtimeMs?: number | undefined;
      checkedEpochSize?: number | undefined;
    }
  | undefined;
let activeUnlock: UnlockSession | undefined;
let passphraseProvider: PassphraseProvider | undefined;

export function setPassphraseProvider(fn?: PassphraseProvider): void {
  passphraseProvider = fn;
}

const DEFAULT_HELLO_IDLE_MINUTES = 15;
const DEFAULT_HELLO_MAX_MINUTES = 60;

function helloWindowConfig(): { idleMs: number; hardCapMs: number } {
  const rawEnv = process.env.HUSHKEY_HELLO_MINUTES;
  const explicit = rawEnv !== undefined && rawEnv.trim() !== "";
  const minutes = explicit ? Number(rawEnv) : DEFAULT_HELLO_IDLE_MINUTES;
  // Never under a few seconds: one command checks a grant and then decrypts, and that is one gesture.
  // Cap at signed 32-bit max so setTimeout never overflows and triggers an immediate relock.
  const validExplicit = explicit && Number.isFinite(minutes) && minutes >= 0;
  const raw = validExplicit ? minutes * 60_000 : DEFAULT_HELLO_IDLE_MINUTES * 60_000;
  const idleMs = Math.min(MAX_TIMEOUT_MS, Math.max(5000, Math.floor(raw)));
  const hardCapMs = validExplicit ? idleMs : Math.min(MAX_TIMEOUT_MS, DEFAULT_HELLO_MAX_MINUTES * 60_000);
  return { idleMs, hardCapMs };
}

let expiryTimer: ReturnType<typeof setTimeout> | undefined;

function clearLocalKey(): void {
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
  }
  if (unlocked) {
    zeroize(unlocked.key);
    unlocked = undefined;
  }
}

function readRelockEpochSignal(dir = dataDir()): { mtimeMs: number; contentMs: number; size: number } | undefined {
  const path = join(dir, "relock.epoch");
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
    return undefined;
  }
  let contentMs = 0;
  try {
    const parsed = Number(readFileSync(path, "utf8").trim());
    if (Number.isFinite(parsed) && parsed > 0) contentMs = parsed;
  } catch {
    // mtimeMs still provides a reliable relock signal.
  }
  return { mtimeMs: st.mtimeMs, contentMs, size: st.size };
}

function writeAtomicNonSensitive(targetPath: string, content: string): void {
  try {
    if (existsSync(targetPath) && lstatSync(targetPath).isSymbolicLink()) return;
  } catch {
    // Continue if target disappeared.
  }
  const tmp = join(dirname(targetPath), `.hk-rt-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    retryTransient(() => renameSync(tmp, targetPath));
  } finally {
    rmSync(tmp, { force: true });
  }
}

function countActiveVaultGrants(vault: VaultFile, now = Date.now()): number {
  let count = 0;
  for (const entry of Object.values(vault.entries)) {
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= now) continue;
    const rawGrants = Array.isArray(entry.allows) ? entry.allows : entry.allow ? [entry.allow] : [];
    for (const g of rawGrants) {
      if (g && typeof g === "object" && !Array.isArray(g)) {
        const rec = g as unknown as Record<string, unknown>;
        if (typeof rec.until === "string" && typeof rec.client === "string" && typeof rec.cwd === "string" && Date.parse(rec.until) > now) {
          count++;
        }
      }
    }
  }
  return count;
}

/** Reads the non-sensitive runtime state snapshot (`runtime-state.json`) if present and valid. */
export function readRuntimeState(): RuntimeState | undefined {
  try {
    const raw = JSON.parse(readFileSync(runtimeStatePath(), "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const mode = raw.lockMode;
    if (mode !== "none" && mode !== "hello-v1" && mode !== "hello-v2" && mode !== "passphrase" && mode !== "hybrid") {
      return undefined;
    }
    const rawUntil =
      raw.unlockedUntilMs === null
        ? null
        : typeof raw.unlockedUntilMs === "number" && Number.isFinite(raw.unlockedUntilMs)
          ? Math.floor(raw.unlockedUntilMs)
          : undefined;
    if (rawUntil === undefined) return undefined;
    if (typeof raw.activeGrants !== "number" || !Number.isFinite(raw.activeGrants) || raw.activeGrants < 0) {
      return undefined;
    }
    if (typeof raw.updatedAt !== "string" || Number.isNaN(Date.parse(raw.updatedAt))) {
      return undefined;
    }
    const now = Date.now();
    const updatedAtMs = Date.parse(raw.updatedAt);
    const epoch = readRelockEpochSignal();
    const relockedSince =
      rawUntil !== null &&
      epoch !== undefined &&
      (epoch.mtimeMs > updatedAtMs + 1 || epoch.contentMs > updatedAtMs);
    const unlockedUntilMs = rawUntil !== null && rawUntil > now && !relockedSince ? rawUntil : null;
    return {
      lockMode: mode,
      unlockedUntilMs,
      activeGrants: Math.floor(raw.activeGrants),
      updatedAt: raw.updatedAt,
    };
  } catch {
    return undefined;
  }
}

function syncRuntimeState(options: {
  vault?: VaultFile | undefined;
  lockModeOverride?: LockMode | undefined;
  forceRelocked?: boolean | undefined;
  unlockedUntilOverride?: number | null | undefined;
} = {}): void {
  try {
    const dir = ensureDataDir();
    const now = Date.now();
    let lockMode = options.lockModeOverride;
    if (!lockMode) {
      try {
        lockMode = vaultLockMode();
      } catch {
        lockMode = "none";
      }
    }
    let unlockedUntilMs: number | null = null;
    if (lockMode !== "none" && !options.forceRelocked) {
      if (options.unlockedUntilOverride !== undefined) {
        unlockedUntilMs = options.unlockedUntilOverride;
      } else if (unlocked && unlocked.home === dir) {
        const { idleMs, hardCapMs } = helloWindowConfig();
        const effectiveHardCapAt = Math.min(unlocked.hardCapAt, unlocked.createdAt + hardCapMs);
        const effectiveExpiresAt = Math.min(unlocked.expiresAt, effectiveHardCapAt, unlocked.lastUsedAt + idleMs);
        unlockedUntilMs = effectiveExpiresAt > now ? Math.floor(effectiveExpiresAt) : null;
      } else {
        const prev = readRuntimeState();
        if (prev && prev.lockMode === lockMode && prev.unlockedUntilMs !== null && prev.unlockedUntilMs > now) {
          unlockedUntilMs = prev.unlockedUntilMs;
        }
      }
    }
    let activeGrants = 0;
    try {
      const v = options.vault ?? readVault();
      activeGrants = countActiveVaultGrants(v, now);
    } catch {
      activeGrants = 0;
    }
    const effectiveUpdatedMs =
      unlocked && unlocked.home === dir ? Math.max(now, Math.ceil(unlocked.unlockedAtMs)) : now;
    const payload: RuntimeState = {
      lockMode,
      unlockedUntilMs,
      activeGrants,
      updatedAt: new Date(effectiveUpdatedMs).toISOString(),
    };
    writeAtomicNonSensitive(join(dir, "runtime-state.json"), `${JSON.stringify(payload, null, 2)}\n`);
  } catch {
    // Best-effort non-sensitive state sync; never break vault operations.
  }
}

function scheduleExpiryTimer(key: Buffer, delayMs: number): void {
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = setTimeout(() => {
    if (unlocked?.key === key) {
      clearLocalKey();
      syncRuntimeState({ unlockedUntilOverride: null });
    }
  }, Math.min(MAX_TIMEOUT_MS, Math.max(50, Math.floor(delayMs) + 50)));
  expiryTimer.unref();
}

function cachedKey(touch = false): Buffer | undefined {
  if (!unlocked) return undefined;
  const dir = dataDir();
  if (unlocked.home !== dir) return undefined;
  try {
    const st = statSync(join(dir, "relock.epoch"));
    if (st.mtimeMs > unlocked.unlockedAtMs) {
      clearLocalKey();
      return undefined;
    }
    if (st.mtimeMs !== unlocked.checkedEpochMtimeMs || st.size !== unlocked.checkedEpochSize) {
      let contentMs = 0;
      try {
        const parsed = Number(readFileSync(join(dir, "relock.epoch"), "utf8").trim());
        if (Number.isFinite(parsed)) contentMs = parsed;
      } catch {
        // Ignore transient read failure when mtime check already passed.
      }
      if (contentMs > unlocked.unlockedAtMs) {
        clearLocalKey();
        return undefined;
      }
      unlocked.checkedEpochMtimeMs = st.mtimeMs;
      unlocked.checkedEpochSize = st.size;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      // Non-ENOENT stat error on relock.epoch fails closed if transient check cannot verify.
    }
  }
  const now = Date.now();
  const { idleMs, hardCapMs } = helloWindowConfig();
  const effectiveHardCapAt = Math.min(unlocked.hardCapAt, unlocked.createdAt + hardCapMs);
  const effectiveExpiresAt = Math.min(unlocked.expiresAt, effectiveHardCapAt, unlocked.lastUsedAt + idleMs);
  if (now > effectiveExpiresAt || now > effectiveHardCapAt) {
    // Past its window the key must not linger in this process's memory until the next unlock.
    clearLocalKey();
    syncRuntimeState({ unlockedUntilOverride: null });
    return undefined;
  }
  if (touch) {
    const nextExpiresAt = Math.min(effectiveHardCapAt, now + idleMs);
    unlocked.lastUsedAt = now;
    if (nextExpiresAt > unlocked.expiresAt) {
      const prevExpiresAt = unlocked.expiresAt;
      unlocked.expiresAt = nextExpiresAt;
      scheduleExpiryTimer(unlocked.key, nextExpiresAt - now);
      if (nextExpiresAt - prevExpiresAt >= 1000) {
        syncRuntimeState({ unlockedUntilOverride: Math.floor(nextExpiresAt) });
      }
    }
  }
  return unlocked.key;
}

/** Keeps the unlocked master key for the configured window, then overwrites it even if nothing asks for it again. */
function cacheKey(key: Buffer, home: string): void {
  clearLocalKey();
  const now = Date.now();
  const priorEpoch = readRelockEpochSignal(home);
  const unlockedAtMs = priorEpoch ? Math.max(now, priorEpoch.mtimeMs, priorEpoch.contentMs) : now;
  const { idleMs, hardCapMs } = helloWindowConfig();
  const expiresAt = now + idleMs;
  const hardCapAt = now + hardCapMs;
  unlocked = {
    key,
    unlockedAtMs,
    createdAt: now,
    lastUsedAt: now,
    expiresAt,
    hardCapAt,
    home,
    ...(priorEpoch ? { checkedEpochMtimeMs: priorEpoch.mtimeMs, checkedEpochSize: priorEpoch.size } : {}),
  };
  scheduleExpiryTimer(key, idleMs);
  if (home === dataDir()) {
    syncRuntimeState({ unlockedUntilOverride: Math.floor(Math.min(expiresAt, hardCapAt)) });
  }
}

/** Whether this process currently holds an unlocked master key. For `hushkey doctor` and tests. */
export function hasCachedKey(): boolean {
  return cachedKey(false) !== undefined;
}

/** Whether this process currently holds an unexpired cached master key for the active vault. */
export function isUnlockedCached(): boolean {
  return cachedKey(false) !== undefined;
}

/** Whether an operation that encrypts or decrypts the active vault currently requires an interactive unlock. */
export function needsInteractiveUnlock(): boolean {
  return vaultLocked() && !isUnlockedCached();
}

/** Zeroizes a master key copy if it is not the active cached key in `unlocked`. */
function releaseMasterKey(key: Buffer | undefined): void {
  if (key && key !== unlocked?.key) zeroize(key);
}

/** One Hello key per vault, so a test or side-by-side vault never touches the real one. */
function helloName(): string {
  const home = process.env.HUSHKEY_HOME;
  return home ? `hushkey-vault-${createHash("sha256").update(home).digest("hex").slice(0, 12)}` : "hushkey-vault";
}

function lockModeOf(stored: string | null | undefined): LockMode {
  if (isHybridWrapped(stored)) return "hybrid";
  if (isPassphraseWrapped(stored)) return "passphrase";
  const hv = helloVersion(stored);
  if (hv === 2) return "hello-v2";
  if (hv === 1) return "hello-v1";
  return "none";
}

export function vaultLockMode(): LockMode {
  return lockModeOf(keyringEntry().getPassword());
}

export function vaultLocked(): boolean {
  return vaultLockMode() !== "none";
}

export function helloLocked(): boolean {
  const mode = vaultLockMode();
  return mode === "hello-v1" || mode === "hello-v2" || mode === "hybrid";
}

/**
 * Wipes the in-memory unlocked master key in this process AND broadcasts a cross-process
 * relock epoch (`relock.epoch`) + updated `runtime-state.json` so every sibling process
 * (MCP stdio servers, HTTP server, Control Center, CLI) invalidates its cached key immediately.
 */
export function relockAllProcesses(): void {
  clearLocalKey();
  try {
    const dir = ensureDataDir();
    const now = Date.now();
    const prior = readRelockEpochSignal(dir);
    const priorMax = prior ? Math.max(prior.mtimeMs, prior.contentMs) : 0;
    const epochMs = Math.max(now + 1, Math.floor(priorMax) + 1);
    writeAtomicNonSensitive(join(dir, "relock.epoch"), `${epochMs}\n`);
  } catch {
    // Best-effort cross-process epoch signal; local memory is already zeroized.
  }
  syncRuntimeState({ forceRelocked: true, unlockedUntilOverride: null });
}

/** Drops and zeroizes the cached key across this and any sibling processes sharing `dataDir()`. */
export function relock(): void {
  relockAllProcesses();
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, message: string): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error(message));
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(new Error(message));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(error);
      },
    );
  });
}

async function unwrapWithPassphraseInteractive(
  unwrap: (passphrase: string) => Buffer,
  explicitPassphrase?: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  const cancelledMsg = "Passphrase unlock was cancelled, so the vault stayed locked.";
  if (signal?.aborted) throw new Error(cancelledMsg);
  if (explicitPassphrase !== undefined) {
    return unwrap(explicitPassphrase);
  }
  if (passphraseProvider) {
    const passphrase = await raceAbort(passphraseProvider("unlock", signal), signal, cancelledMsg);
    if (signal?.aborted) throw new Error(cancelledMsg);
    if (!passphrase) throw new Error(cancelledMsg);
    return unwrap(passphrase);
  }
  if (process.env.HUSHKEY_PASSPHRASE) {
    return unwrap(process.env.HUSHKEY_PASSPHRASE);
  }
  const { promptForPassphrase, PageError } = await import("./dialog.js");
  if (signal?.aborted) throw new Error(cancelledMsg);
  let unwrapped: Buffer | undefined;
  let outcome: Awaited<ReturnType<typeof promptForPassphrase>>;
  try {
    outcome = await raceAbort(
      promptForPassphrase({ mode: "unlock", file: vaultPath(), signal, needsUnlock: false }, async (passphrase) => {
        try {
          const next = unwrap(passphrase);
          if (signal?.aborted) {
            zeroize(next);
            throw new Error(cancelledMsg);
          }
          zeroize(unwrapped);
          unwrapped = next;
          return { unlocked: true };
        } catch (error) {
          if (error instanceof Error && /passphrase|decrypt|tag|wrong|hybrid/i.test(error.message)) {
            throw new PageError("wrong");
          }
          throw error;
        }
      }),
      signal,
      cancelledMsg,
    );
  } catch (error) {
    zeroize(unwrapped);
    unwrapped = undefined;
    throw error;
  }
  if (outcome.status !== "done" || !unwrapped || signal?.aborted) {
    zeroize(unwrapped);
    unwrapped = undefined;
    throw new Error(outcome.status === "timeout" ? "Timed out waiting for the vault passphrase." : cancelledMsg);
  }
  return unwrapped;
}

async function unwrapStored(
  stored: string,
  mode: LockMode,
  explicitPassphrase?: string,
  signal?: AbortSignal,
  reason?: string,
): Promise<Buffer> {
  if (mode === "hello-v1" || mode === "hello-v2") {
    return unwrapWithHello(helloName(), stored, signal, reason);
  }
  if (mode === "passphrase") {
    return unwrapWithPassphraseInteractive((passphrase) => unwrapWithPassphrase(stored, passphrase), explicitPassphrase, signal);
  }
  if (mode === "hybrid") {
    const challenge = parseHybridChallenge(stored);
    const helloSig = await signWithHello("sign", helloName(), challenge, signal, reason);
    if (signal?.aborted) throw new Error("Unlock was cancelled, so the vault stayed locked.");
    return unwrapWithPassphraseInteractive((passphrase) => unwrapWithHybrid(helloSig, stored, passphrase), explicitPassphrase, signal);
  }
  throw new Error("The vault is not locked.");
}

/**
 * Prompts for Windows Hello and/or passphrase when the vault is locked and this process has no fresh unlock.
 * Concurrent callers share a single prompt; aborting one caller's signal rejects only that caller, and the
 * underlying unlock prompt/helper is aborted once all waiters have cancelled.
 */
async function unlock(signal?: AbortSignal, reason?: string): Promise<void> {
  const cancelledMsg = "Unlock was cancelled, so the vault stayed locked.";
  const home = dataDir();
  if (signal?.aborted) {
    throw new Error(cancelledMsg);
  }
  while (activeUnlock && (activeUnlock.home !== home || activeUnlock.controller.signal.aborted)) {
    const prev = activeUnlock;
    await raceAbort(prev.promise.catch(() => {}), signal, cancelledMsg);
    if (signal?.aborted) {
      throw new Error(cancelledMsg);
    }
    if (cachedKey()) return;
  }
  const stored = keyringEntry().getPassword();
  const mode = lockModeOf(stored);
  if (mode === "none" || !stored) {
    clearLocalKey();
    return;
  }
  if (cachedKey()) return;
  if (!activeUnlock) {
    clearLocalKey();
    const controller = new AbortController();
    const session: UnlockSession = {
      home,
      controller,
      waiters: 0,
      settled: false,
      promise: unwrapStored(stored, mode, undefined, controller.signal, reason)
        .then((key) => {
          if (controller.signal.aborted) {
            zeroize(key);
            throw new Error(cancelledMsg);
          }
          cacheKey(key, home);
        })
        .finally(() => {
          session.settled = true;
          if (activeUnlock === session) activeUnlock = undefined;
        }),
    };
    session.promise.catch(() => {});
    activeUnlock = session;
  }
  const session = activeUnlock;
  session.waiters++;
  if (!signal) {
    try {
      await session.promise;
    } finally {
      session.waiters = Math.max(0, session.waiters - 1);
    }
    return;
  }
  return new Promise<void>((resolveWaiter, rejectWaiter) => {
    let done = false;
    const leave = () => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      session.waiters = Math.max(0, session.waiters - 1);
    };
    const onAbort = () => {
      leave();
      if (session.waiters === 0 && !session.settled) {
        session.controller.abort();
      }
      rejectWaiter(new Error(cancelledMsg));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    session.promise.then(
      () => {
        leave();
        resolveWaiter();
      },
      (error) => {
        leave();
        rejectWaiter(error);
      },
    );
  });
}

/**
 * Writes the vault's credential and checks that it stays written. On a machine where several
 * programs use the credential store at once, a change has been seen to report success and then be
 * undone a moment later, so the value is read back twice, a little apart, before anything is
 * built on it. These writes are rare (first use, lock, unlock), so the pause does not matter.
 */
function storeCredential(value: string): void {
  for (let attempt = 0; attempt < 5; attempt++) {
    keyringEntry().setPassword(value);
    if (keyringEntry().getPassword() === value) {
      sleepSync(40);
      if (keyringEntry().getPassword() === value) return;
    }
    sleepSync(60 * (attempt + 1));
  }
  throw new Error("The system credential store did not keep the vault key. Nothing else was changed; try again.");
}

/** Removes the vault's credential and checks that it stays removed. */
function removeCredential(): void {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      keyringEntry().deletePassword();
    } catch {
      // Nothing stored.
    }
    sleepSync(40);
    if (!keyringEntry().getPassword()) return;
  }
}

function masterKey(vault: VaultFile): Buffer {
  const entry = keyringEntry();
  const stored = entry.getPassword();
  const mode = lockModeOf(stored);
  if (mode !== "none") {
    const cached = cachedKey(true);
    if (cached) return cached;
    throw new VaultLockedError(`The vault is locked (${mode}).`);
  }
  if (stored) {
    if (stored.length % 4 !== 0 || !STRICT_BASE64_RE.test(stored)) {
      throw new Error("The vault master key in the system credential store is damaged.");
    }
    const buf = Buffer.from(stored, "base64");
    if (buf.length !== 32) {
      zeroize(buf);
      throw new Error("The vault master key in the system credential store is damaged (expected 32 bytes).");
    }
    return buf;
  }
  if (Object.keys(vault.entries).length > 0) {
    // Minting a new key here would silently orphan every stored secret.
    throw new Error("The vault master key is missing from the system credential store, so stored secrets cannot be decrypted.");
  }
  const key = randomBytes(32);
  storeCredential(key.toString("base64"));
  return key;
}

function parseVaultContent(raw: string, path: string): VaultFile {
  const parsed = JSON.parse(raw) as VaultFile;
  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed.version !== 1 && parsed.version !== 2) ||
    typeof parsed.entries !== "object" ||
    parsed.entries === null ||
    Array.isArray(parsed.entries)
  ) {
    throw new Error(`Unrecognized vault format at ${path}`);
  }
  if (parsed.version === 2) {
    const c = parsed.crypto;
    if (!c || typeof c !== "object" || c.cipher !== "aes-256-gcm" || c.kdf !== "hkdf-sha512") {
      throw new Error(`Unsupported vault v2 cryptographic header at ${path}`);
    }
  }
  return parsed;
}

function readVault(): VaultFile {
  let raw: string;
  try {
    raw = retryTransient(() => readFileSync(vaultPath(), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { version: 2, crypto: { ...VAULT_V2_CRYPTO }, entries: {} };
    }
    if (isTransientFsError(error)) throw error;
    const hint = existsSync(prevPath())
      ? ` The copy from before the last write is at ${prevPath()}; \`hushkey recover\` puts it back.`
      : " Restore the secrets from a backup with `hushkey import`.";
    throw new Error(`The vault file at ${vaultPath()} is damaged (${error instanceof Error ? error.message : String(error)}).${hint}`);
  }
  try {
    JSON.parse(raw);
  } catch (error) {
    const hint = existsSync(prevPath())
      ? ` The copy from before the last write is at ${prevPath()}; \`hushkey recover\` puts it back.`
      : " Restore the secrets from a backup with `hushkey import`.";
    throw new Error(`The vault file at ${vaultPath()} is damaged (${error instanceof Error ? error.message : String(error)}).${hint}`);
  }
  return parseVaultContent(raw, vaultPath());
}

function writeVault(vault: VaultFile, options: { keepPrev?: boolean } = {}): void {
  const keepPrev = options.keepPrev ?? true;
  const out: VaultFile = {
    version: 2,
    crypto: { ...VAULT_V2_CRYPTO },
    entries: vault.entries,
  };
  if (keepPrev) {
    try {
      // One generation back, so a write that ends up damaged on disk still leaves something to recover from.
      if (existsSync(vaultPath())) {
        const prevContent = retryTransient(() => readFileSync(vaultPath(), "utf8"));
        writeFileDurable(prevPath(), prevContent, `${prevPath()}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
      }
    } catch {
      // The copy is a convenience; failing to make it must not block the write itself.
    }
  }
  // `dataDir()` is already restricted to the current user by `ensurePrivateDir`, and `vault.json`
  // holds only AES-256-GCM ciphertexts. Durable atomic rename avoids 4x icacls spawns per write
  // under contended multi-process writes while keeping atomic crash safety.
  writeFileDurable(vaultPath(), JSON.stringify(out, null, 2), `${vaultPath()}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  if (!keepPrev) {
    try {
      removeFile(prevPath());
    } catch {
      // Best-effort cleanup of previous copy on security-tightening writes.
    }
  }
  const expired = pendingExpiry.get(vault);
  if (expired && expired.length > 0) {
    pendingExpiry.delete(vault);
    record({ event: "expire", secrets: expired });
  }
  syncRuntimeState({ vault });
}

/** Names dropped for being past their expiry, logged once the vault without them is on disk. */
const pendingExpiry = new WeakMap<VaultFile, string[]>();

/** Puts back the copy of the vault from before the last write, keeping the current file aside. */
export async function recoverVault(): Promise<{ restored: number; keptAs: string | undefined }> {
  return withLock(() => {
    if (!existsSync(prevPath())) throw new Error(`There is no previous copy at ${prevPath()}.`);
    const raw = readFileSync(prevPath(), "utf8");
    let prev: VaultFile;
    try {
      prev = parseVaultContent(raw, prevPath());
    } catch (error) {
      throw new Error(`The previous copy at ${prevPath()} is not a vault file (${error instanceof Error ? error.message : String(error)}).`);
    }
    let keptAs: string | undefined;
    if (existsSync(vaultPath())) {
      keptAs = `${vaultPath()}.damaged-${Date.now()}`;
      retryTransient(() => renameSync(vaultPath(), keptAs!));
    }
    writeFilePrivate(vaultPath(), raw);
    syncRuntimeState({ vault: prev });
    return { restored: Object.keys(prev.entries).length, keptAs };
  });
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const LOCK_WAIT_TIMEOUT_MS = 12_500;
const LOCK_LIVE_PID_STALE_MS = 60_000;
const LOCK_UNWRITTEN_OWNER_STALE_MS = 500;

async function withLock<T>(fn: () => T): Promise<T> {
  ensureDataDir();
  const owner = `${process.pid}:${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = openSync(lockPath(), "wx");
      try {
        writeSync(fd, owner);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const transient = isTransientFsError(error);
      if (code !== "EEXIST" && !transient) throw error;
      if (code === "EEXIST") {
        try {
          const age = Date.now() - statSync(lockPath()).mtimeMs;
          const current = readFileSync(lockPath(), "utf8");
          const colonIdx = current.indexOf(":");
          const holderPid = colonIdx > 0 ? Number(current.slice(0, colonIdx)) : 0;
          const deadHolder = holderPid > 0 && !pidAlive(holderPid);
          const unwrittenCrash = !(holderPid > 0) && age > LOCK_UNWRITTEN_OWNER_STALE_MS;
          const liveStalled = holderPid > 0 && age > LOCK_LIVE_PID_STALE_MS;
          if (deadHolder || unwrittenCrash || liveStalled) {
            const stale = `${lockPath()}.stale.${randomBytes(6).toString("hex")}`;
            try {
              renameSync(lockPath(), stale);
              removeFile(stale);
              if (deadHolder) continue;
            } catch {
              // Another process already took over or removed the stale lock; retry cleanly.
            }
          }
        } catch {
          // Lock vanished or was still being written; retry cleanly.
        }
      }
      if (attempt >= 20 && Date.now() >= deadline) {
        // A directory that really is not writable keeps answering EPERM; report that, not a timeout.
        if (transient) throw error;
        throw new Error("Timed out waiting for the vault lock.");
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    return fn();
  } finally {
    try {
      if (readFileSync(lockPath(), "utf8") === owner) removeFile(lockPath());
    } catch {
      // Already gone or replaced after an extreme stall.
    }
  }
}

/**
 * Like `withLock`, for work that decrypts or encrypts. When the vault turns out to be locked,
 * unlocks it first and runs the work again; `fn` writes nothing before it has the key.
 */
async function withKey<T>(fn: () => T, signal?: AbortSignal, reason?: string): Promise<T> {
  try {
    return await withLock(fn);
  } catch (error) {
    if (!(error instanceof VaultLockedError)) throw error;
  }
  await unlock(signal, reason);
  return withLock(fn);
}

/**
 * Puts the master key behind Windows Hello v2 (HKDF-SHA-512): from here on, decrypting takes a
 * fingerprint, face or PIN, and what is left in the credential store is useless without one.
 */
export async function enableHelloLock(signal?: AbortSignal, reason?: string): Promise<void> {
  if (vaultLocked()) throw new Error(`The vault is already locked (${vaultLockMode()}). Run \`hushkey unlock\` first.`);
  if (!(await helloAvailable(helloName()))) {
    throw new Error("Windows Hello is not available here: it needs Windows with a PIN, fingerprint or face set up, and the hushkey-window helper built.");
  }
  const key = await withLock(() => masterKey(readVault()));
  const home = dataDir();
  let helloCreated = false;
  try {
    const effectiveReason =
      reason ??
      (resolveHelloLang() === "zh" ? "Hushkey · 设置 Windows Hello 锁定" : "Hushkey · Set up Windows Hello lock");
    const wrapped = await wrapWithHello(helloName(), key, effectiveReason, signal);
    helloCreated = true;
    await withLock(() => {
      // Only swap in the locked form if the store still holds the key that was just wrapped.
      if (keyringEntry().getPassword() !== key.toString("base64")) {
        throw new Error("The master key changed while Windows Hello was being set up. Nothing was changed; try again.");
      }
      storeCredential(wrapped);
    });
    cacheKey(key, home);
  } catch (error) {
    if (helloCreated) await forgetHelloKey(helloName()).catch(() => {});
    zeroize(key);
    throw error;
  }
}

/**
 * Puts the master key behind a post-quantum symmetric passphrase lock (`pq1.`: Argon2id + HKDF-SHA-512 + AES-256-GCM).
 */
export async function enablePassphraseLock(passphrase: string): Promise<void> {
  if (vaultLocked()) throw new Error(`The vault is already locked (${vaultLockMode()}). Run \`hushkey unlock\` first.`);
  if (typeof passphrase !== "string" || passphrase.length < MIN_LOCK_PASSPHRASE) {
    throw new Error(`Passphrase must be at least ${MIN_LOCK_PASSPHRASE} characters.`);
  }
  const key = await withLock(() => masterKey(readVault()));
  const home = dataDir();
  try {
    const wrapped = wrapWithPassphrase(key, passphrase);
    await withLock(() => {
      if (keyringEntry().getPassword() !== key.toString("base64")) {
        throw new Error("The master key changed while passphrase lock was being set up. Nothing was changed; try again.");
      }
      storeCredential(wrapped);
    });
    cacheKey(key, home);
  } catch (error) {
    zeroize(key);
    throw error;
  }
}

/**
 * Puts the master key behind a post-quantum hybrid lock (`hybrid1.`: Windows Hello + Argon2id passphrase + HKDF-SHA-512 + AES-256-GCM).
 */
export async function enableHybridLock(passphrase: string, signal?: AbortSignal, reason?: string): Promise<void> {
  if (vaultLocked()) throw new Error(`The vault is already locked (${vaultLockMode()}). Run \`hushkey unlock\` first.`);
  if (typeof passphrase !== "string" || passphrase.length < MIN_LOCK_PASSPHRASE) {
    throw new Error(`Passphrase must be at least ${MIN_LOCK_PASSPHRASE} characters.`);
  }
  if (!(await helloAvailable(helloName()))) {
    throw new Error("Windows Hello is not available here: it needs Windows with a PIN, fingerprint or face set up, and the hushkey-window helper built.");
  }
  const key = await withLock(() => masterKey(readVault()));
  const home = dataDir();
  let helloCreated = false;
  try {
    const challenge = randomBytes(32);
    const effectiveReason =
      reason ?? (resolveHelloLang() === "zh" ? "Hushkey · 设置混合锁定" : "Hushkey · Set up hybrid lock");
    const helloSig = await createAndVerifyHello(helloName(), challenge, effectiveReason, signal);
    helloCreated = true;
    const wrapped = wrapWithHybrid(helloSig, challenge, key, passphrase);
    await withLock(() => {
      if (keyringEntry().getPassword() !== key.toString("base64")) {
        throw new Error("The master key changed while hybrid lock was being set up. Nothing was changed; try again.");
      }
      storeCredential(wrapped);
    });
    cacheKey(key, home);
  } catch (error) {
    if (helloCreated) await forgetHelloKey(helloName()).catch(() => {});
    zeroize(key);
    throw error;
  }
}

/** Takes the master key back out from behind any lock (`hello-v1`, `hello-v2`, `passphrase`, or `hybrid`). */
export async function disableLock(passphrase?: string, reason?: string, signal?: AbortSignal): Promise<void> {
  const stored = keyringEntry().getPassword();
  const mode = lockModeOf(stored);
  if (mode === "none" || !stored) throw new Error("The vault is not locked.");
  const key = await unwrapStored(stored, mode, passphrase, signal, reason);
  try {
    // Checked before the Hello key is forgotten below: without either one the vault could not be opened again.
    await withLock(() => {
      if (keyringEntry().getPassword() !== stored) {
        throw new Error("The vault lock changed while it was being disabled. Nothing was changed; try again.");
      }
      storeCredential(key.toString("base64"));
    });
    relock();
    if (mode === "hello-v1" || mode === "hello-v2" || mode === "hybrid") {
      await forgetHelloKey(helloName());
    }
  } finally {
    zeroize(key);
  }
}

/** Backward-compatible alias for `disableLock`. */
export const disableHelloLock = disableLock;

function normalizeGrantClient(client: string | undefined): string {
  if (!client) return "";
  return formatClientName(client) ?? client;
}

function compareGrants(a: AllowGrant, b: AllowGrant): number {
  if (a.client !== b.client) return a.client < b.client ? -1 : 1;
  if (a.cwd !== b.cwd) return a.cwd < b.cwd ? -1 : 1;
  if (a.until !== b.until) return a.until < b.until ? -1 : 1;
  return 0;
}

function isValidGrant(value: unknown): value is AllowGrant {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const g = value as Record<string, unknown>;
  return typeof g.until === "string" && typeof g.client === "string" && typeof g.cwd === "string";
}

function readEntryGrants(name: string, entry: Pick<StoredEntry, "allow" | "allows">): AllowGrant[] {
  if (entry.allow !== undefined && entry.allows !== undefined) {
    throw new Error(`Malformed grant fields for entry ${name}.`);
  }
  if (entry.allows !== undefined) {
    if (!Array.isArray(entry.allows) || !entry.allows.every(isValidGrant)) {
      throw new Error(`Malformed grant list for entry ${name}.`);
    }
    return entry.allows.map((g) => ({ until: g.until, client: g.client, cwd: g.cwd }));
  }
  if (entry.allow !== undefined) {
    if (!isValidGrant(entry.allow)) {
      throw new Error(`Malformed grant for entry ${name}.`);
    }
    return [{ until: entry.allow.until, client: entry.allow.client, cwd: entry.allow.cwd }];
  }
  return [];
}

function canonicalizeGrants(grants: AllowGrant[], now = Date.now(), pinned?: AllowGrant): AllowGrant[] {
  const byScope = new Map<string, AllowGrant>();
  for (const g of grants) {
    const untilMs = Date.parse(g.until);
    if (!Number.isFinite(untilMs) || untilMs <= now) continue;
    const client = normalizeGrantClient(g.client);
    const cwd = g.cwd;
    const key = `${client}\0${cwd}`;
    const existing = byScope.get(key);
    if (!existing || Date.parse(existing.until) < untilMs) {
      byScope.set(key, { until: g.until, client, cwd });
    }
  }
  if (pinned) {
    const pinnedClient = normalizeGrantClient(pinned.client);
    byScope.set(`${pinnedClient}\0${pinned.cwd}`, { until: pinned.until, client: pinnedClient, cwd: pinned.cwd });
  }
  let active = [...byScope.values()];
  if (active.length > MAX_ALLOW_GRANTS) {
    const pinnedKey = pinned ? `${normalizeGrantClient(pinned.client)}\0${pinned.cwd}` : undefined;
    active.sort((a, b) => {
      const aPinned = pinnedKey !== undefined && `${a.client}\0${a.cwd}` === pinnedKey ? 1 : 0;
      const bPinned = pinnedKey !== undefined && `${b.client}\0${b.cwd}` === pinnedKey ? 1 : 0;
      if (aPinned !== bPinned) return bPinned - aPinned;
      return Date.parse(b.until) - Date.parse(a.until) || compareGrants(a, b);
    });
    active = active.slice(0, MAX_ALLOW_GRANTS);
  }
  active.sort(compareGrants);
  return active;
}

function applyGrants(entry: StoredEntry, grants: AllowGrant[]): AllowGrant[] | undefined {
  delete entry.allow;
  if (grants.length > 0) {
    entry.allows = grants;
    return grants;
  }
  delete entry.allows;
  return undefined;
}

function entryAad(
  name: string,
  meta: { aad?: number; salt?: string; confirm?: boolean; expiresAt: string | null; allow?: AllowGrant; allows?: AllowGrant[] },
): Buffer {
  if (meta.allow !== undefined && meta.allows !== undefined) {
    throw new Error(`Malformed grant fields for entry ${name}.`);
  }
  if (meta.aad === 3) {
    if (typeof meta.salt !== "string" || meta.salt.length === 0) {
      throw new Error(`Missing salt for vault v2 entry ${name}.`);
    }
    let grantSlot: null | [string, string, string] | [string, string, string][] = null;
    if (meta.allows !== undefined) {
      if (!Array.isArray(meta.allows) || !meta.allows.every(isValidGrant)) {
        throw new Error(`Malformed grant list for entry ${name}.`);
      }
      grantSlot = meta.allows.map((g) => [g.until, g.client, g.cwd]);
    } else if (meta.allow !== undefined) {
      if (!isValidGrant(meta.allow)) {
        throw new Error(`Malformed grant for entry ${name}.`);
      }
      grantSlot = [meta.allow.until, meta.allow.client, meta.allow.cwd];
    }
    return Buffer.from(
      JSON.stringify([
        3,
        name,
        meta.confirm ?? true,
        meta.expiresAt,
        grantSlot,
        meta.salt,
      ]),
    );
  }
  if (meta.aad === 2) {
    if (meta.allows !== undefined) {
      throw new Error(`Unsupported multi-slot grants for AAD v2 entry ${name}.`);
    }
    return Buffer.from(
      JSON.stringify([
        name,
        meta.confirm ?? true,
        meta.expiresAt,
        meta.allow ? [meta.allow.until, meta.allow.client, meta.allow.cwd] : null,
      ]),
    );
  }
  if (meta.aad === undefined) {
    if (meta.allows !== undefined) {
      throw new Error(`Unsupported multi-slot grants for legacy v1 entry ${name}.`);
    }
    return Buffer.from(name);
  }
  throw new Error(`Unsupported entry AAD version (${String(meta.aad)}) for ${name}.`);
}

/**
 * Keyed fingerprint of a value. Two secrets with the same value get the same fingerprint, which is
 * how duplicates are found without decrypting; without the master key it cannot be tested against guesses.
 */
function fingerprint(key: Buffer, value: string): string {
  const fpKey = Buffer.from(hkdfSync("sha512", key, Buffer.alloc(0), Buffer.from("hushkey-fingerprint-v1"), 32));
  try {
    return createHmac("sha256", fpKey).update(value, "utf8").digest("base64url").slice(0, 22);
  } finally {
    zeroize(fpKey);
  }
}

const MAX_GROUP_LENGTH = 40;

/** Trims a group label; an empty one means "no group". */
export function normalizeGroup(raw: string | undefined): string | undefined {
  const group = raw?.trim().replace(/\s+/g, " ").slice(0, MAX_GROUP_LENGTH);
  return group ? group : undefined;
}

/** Case-insensitive canonical key for a group label (`""` when unset), preserving `normalizeGroup` display casing. */
export function groupKey(group: string | undefined): string {
  return (normalizeGroup(group) ?? "").toLowerCase();
}

function seal(
  key: Buffer,
  name: string,
  value: string,
  meta: { confirm: boolean; expiresAt: string | null; allows?: AllowGrant[] },
): Pick<StoredEntry, "aad" | "salt" | "iv" | "tag" | "data"> {
  const salt = randomBytes(32);
  const saltB64 = salt.toString("base64");
  const iv = randomBytes(12);
  const subkey = deriveEntryKey(key, salt, name);
  try {
    const cipher = createCipheriv("aes-256-gcm", subkey, iv, { authTagLength: 16 });
    const allows = meta.allows && meta.allows.length > 0 ? meta.allows : undefined;
    cipher.setAAD(entryAad(name, { aad: 3, salt: saltB64, confirm: meta.confirm, expiresAt: meta.expiresAt, ...(allows ? { allows } : {}) }));
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return {
      aad: 3,
      salt: saltB64,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
  } finally {
    zeroize(subkey);
  }
}

function unseal(key: Buffer, name: string, entry: StoredEntry): string {
  if (typeof entry.iv !== "string" || typeof entry.tag !== "string" || typeof entry.data !== "string") {
    throw new Error(`Malformed encrypted fields for entry ${name}.`);
  }
  const iv = Buffer.from(entry.iv, "base64");
  const tag = Buffer.from(entry.tag, "base64");
  if (iv.length !== 12) throw new Error(`Invalid IV length for entry ${name}.`);
  if (tag.length !== 16) throw new Error(`Invalid authentication tag length for entry ${name}.`);

  if (entry.aad === 3) {
    if (typeof entry.salt !== "string" || entry.salt.length === 0) {
      throw new Error(`Missing salt for vault v2 entry ${name}.`);
    }
    const salt = Buffer.from(entry.salt, "base64");
    if (salt.length < 16 || salt.length > 64) throw new Error(`Invalid salt length for vault v2 entry ${name}.`);
    const subkey = deriveEntryKey(key, salt, name);
    let plainBuf: Buffer | undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", subkey, iv, { authTagLength: 16 });
      decipher.setAAD(entryAad(name, entry));
      decipher.setAuthTag(tag);
      plainBuf = Buffer.concat([decipher.update(Buffer.from(entry.data, "base64")), decipher.final()]);
      return plainBuf.toString("utf8");
    } finally {
      zeroize(subkey, plainBuf);
    }
  }
  if (entry.aad === 2 || entry.aad === undefined) {
    let plainBuf: Buffer | undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
      decipher.setAAD(entryAad(name, entry));
      decipher.setAuthTag(tag);
      plainBuf = Buffer.concat([decipher.update(Buffer.from(entry.data, "base64")), decipher.final()]);
      return plainBuf.toString("utf8");
    } finally {
      zeroize(plainBuf);
    }
  }
  throw new Error(`Unsupported entry AAD version (${String(entry.aad)}) for ${name}.`);
}

function isExpired(entry: Pick<StoredEntry, "expiresAt">, now = Date.now()): boolean {
  return Boolean(entry.expiresAt && Date.parse(entry.expiresAt) <= now);
}

function purgeExpired(vault: VaultFile, now = Date.now()): boolean {
  let changed = false;
  let key: Buffer | undefined;
  try {
    for (const [name, entry] of Object.entries(vault.entries)) {
      if (entry.expiresAt && Date.parse(entry.expiresAt) <= now) {
        delete vault.entries[name];
        pendingExpiry.set(vault, [...(pendingExpiry.get(vault) ?? []), name]);
        changed = true;
        continue;
      }
      const hasLegacyExpired = Boolean(entry.allow && Date.parse(entry.allow.until) <= now);
      const hasAllowsExpired = Boolean(Array.isArray(entry.allows) && entry.allows.some((g) => !isValidGrant(g) || Date.parse(g.until) <= now));
      if (hasLegacyExpired || hasAllowsExpired) {
        try {
          key ??= masterKey(vault);
        } catch (error) {
          // A lapsed grant is ignored wherever it is read; tidying it up can wait for the next unlock.
          if (error instanceof VaultLockedError) continue;
          throw error;
        }
        try {
          const value = unseal(key, name, entry);
          const active = canonicalizeGrants(readEntryGrants(name, entry), now);
          const allows = applyGrants(entry, active);
          Object.assign(entry, seal(key, name, value, { confirm: entry.confirm ?? true, expiresAt: entry.expiresAt, ...(allows ? { allows } : {}) }));
          changed = true;
        } catch {
          // Corrupted ciphertext on one entry must not break listing or deleting other entries.
        }
      }
    }
    return changed;
  } finally {
    releaseMasterKey(key);
  }
}

function toMeta(name: string, entry: StoredEntry, now = Date.now()): SecretMeta {
  const { iv: _iv, tag: _tag, data: _data, aad: _aad, salt: _salt, fp: _fp, allow, allows, client: rawClient, ...meta } = entry;
  const rawGrants = Array.isArray(allows) ? allows : allow ? [allow] : [];
  const activeGrants: AllowGrant[] = rawGrants
    .filter((g) => isValidGrant(g) && Date.parse(g.until) > now)
    .map((g) => ({ until: g.until, client: normalizeGrantClient(g.client), cwd: g.cwd }))
    .sort(compareGrants);
  const latestUntil =
    activeGrants.length > 0
      ? activeGrants.reduce((best, g) => (Date.parse(g.until) > Date.parse(best) ? g.until : best), activeGrants[0]!.until)
      : undefined;
  const normalizedClient = formatClientName(rawClient);
  return {
    name,
    ...meta,
    ...(normalizedClient ? { client: normalizedClient } : {}),
    confirm: entry.confirm ?? true,
    ...(latestUntil ? { allowedUntil: latestUntil } : {}),
    ...(activeGrants.length > 0 ? { grants: activeGrants } : {}),
  };
}

/** Re-seals all legacy v1 entries into v2 (per-entry HKDF-SHA-512 + AES-256-GCM) atomically without altering values or metadata. */
export async function migrateVault(reason?: string, signal?: AbortSignal): Promise<{ upgraded: number; total: number; fingerprinted: number }> {
  return withKey(() => {
    const vault = readVault();
    const entries = Object.entries(vault.entries);
    const total = entries.length;
    const needsKey = entries.some(([, entry]) => entry.aad !== 3 || !entry.fp);
    const key = needsKey ? masterKey(vault) : undefined;
    try {
      let upgraded = 0;
      let fingerprinted = 0;
      for (const [name, entry] of entries) {
        if (entry.aad === 3) {
          if (!entry.fp) {
            entry.fp = fingerprint(key!, unseal(key!, name, entry));
            fingerprinted++;
          }
          continue;
        }
        const plain = unseal(key!, name, entry);
        entry.fp = fingerprint(key!, plain);
        const active = canonicalizeGrants(readEntryGrants(name, entry));
        const allows = applyGrants(entry, active);
        Object.assign(
          entry,
          seal(key!, name, plain, {
            confirm: entry.confirm ?? true,
            expiresAt: entry.expiresAt,
            ...(allows ? { allows } : {}),
          }),
        );
        upgraded++;
      }
      if (upgraded > 0 || fingerprinted > 0 || (existsSync(vaultPath()) && vault.version !== 2)) {
        writeVault(vault);
      }
      return { upgraded, total, fingerprinted };
    } finally {
      releaseMasterKey(key);
    }
  }, signal, reason);
}

export async function listSecrets(): Promise<SecretMeta[]> {
  return withLock(() => {
    const vault = readVault();
    if (purgeExpired(vault)) writeVault(vault, { keepPrev: false });
    const now = Date.now();
    const byFingerprint = new Map<string, string[]>();
    for (const [name, entry] of Object.entries(vault.entries)) {
      if (typeof entry.fp === "string" && entry.fp) byFingerprint.set(entry.fp, [...(byFingerprint.get(entry.fp) ?? []), name]);
    }
    return Object.entries(vault.entries)
      .map(([name, entry]) => {
        const same = typeof entry.fp === "string" ? (byFingerprint.get(entry.fp) ?? []).filter((other) => other !== name).sort() : [];
        return { ...toMeta(name, entry, now), ...(same.length > 0 ? { duplicateOf: same } : {}) };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  });
}

/**
 * Filters and ranks a secret list by a free-text query over name (raw, space-separated, and
 * underscore-free concatenated forms), purpose, and group. Combines ranked strong buckets
 * (exact/prefix name > all-words-in-name > contiguous whole phrase > all-words across fields)
 * without short-circuiting name matches when `whole` matches only `purpose`, then falls back
 * to partial multi-word matches ranked by hit count.
 */
export function searchSecrets<T extends { name: string; purpose?: string | undefined; group?: string | undefined }>(list: T[], query: string): T[] {
  const phrase = query.trim().toLowerCase();
  if (!phrase) return list;

  const rawTokens = phrase.split(/[\s,;，、_.\-/]+/).filter(Boolean);
  const keepSingleChar = rawTokens.length >= 2;
  const words = [...new Set(rawTokens.filter((word) => (keepSingleChar ? word.length >= 1 : word.length >= 2)))];
  const hasPhraseCompact = !/[,;，、]/.test(phrase);
  const phraseCompact = hasPhraseCompact ? phrase.replace(/[\s_.\-/]+/g, "") : "";

  const wordMatchers = words.map((word) => {
    if (word.length === 1 && /^[a-z0-9]$/.test(word)) {
      const re = new RegExp(`(?:^|[^a-z0-9])${word}`);
      return (haystack: string) => re.test(haystack);
    }
    return (haystack: string) => haystack.includes(word);
  });

  const exactName: T[] = [];
  const prefixName: T[] = [];
  const nameAllWords: T[] = [];
  const wholeMatch: T[] = [];
  const allWordsMatch: T[] = [];
  const partialScored: Array<{ item: T; hits: number; nameHits: number }> = [];

  for (const item of list) {
    const nameLower = item.name.toLowerCase();
    const nameSpace = nameLower.replace(/_/g, " ");
    const nameCompact = nameLower.replace(/_/g, "");
    const nameText = `${nameLower} ${nameSpace} ${nameCompact}`;
    const fullText = `${nameText} ${(item.purpose ?? "").toLowerCase()} ${(item.group ?? "").toLowerCase()}`;

    const isExact =
      nameLower === phrase ||
      nameSpace === phrase ||
      (phraseCompact.length >= 2 && nameCompact === phraseCompact);
    const isPrefix =
      !isExact &&
      (nameLower.startsWith(phrase) ||
        nameSpace.startsWith(phrase) ||
        (phraseCompact.length >= 2 && nameCompact.startsWith(phraseCompact)));
    const isWhole =
      fullText.includes(phrase) || (phraseCompact.length >= 2 && fullText.includes(phraseCompact));

    let hits = 0;
    let nameHits = 0;
    for (const matchWord of wordMatchers) {
      if (matchWord(fullText)) hits++;
      if (matchWord(nameText)) nameHits++;
    }
    const hasAllWords = words.length >= 2 && hits === words.length;
    const hasAllWordsInName = words.length >= 2 && nameHits === words.length;

    if (isExact) exactName.push(item);
    else if (isPrefix) prefixName.push(item);
    else if (hasAllWordsInName) nameAllWords.push(item);
    else if (isWhole) wholeMatch.push(item);
    else if (hasAllWords) allWordsMatch.push(item);
    else if (words.length >= 2 && hits > 0) {
      partialScored.push({ item, hits, nameHits });
    }
  }

  const strong = [...exactName, ...prefixName, ...nameAllWords, ...wholeMatch, ...allWordsMatch];
  if (strong.length > 0) {
    return [...new Set(strong)];
  }
  if (words.length < 2) return [];
  return partialScored
    .sort((a, b) => b.hits - a.hits || b.nameHits - a.nameHits)
    .map((entry) => entry.item);
}

/** How many live stored secrets have no fingerprint yet (stored before fingerprints existed); `hushkey migrate` adds them. */
export async function missingFingerprints(): Promise<number> {
  return withLock(() => {
    const now = Date.now();
    return Object.values(readVault().entries).filter((entry) => !isExpired(entry, now) && !entry.fp).length;
  });
}

export async function getMeta(name: string): Promise<SecretMeta | undefined> {
  return (await listSecrets()).find((meta) => meta.name === name);
}

/** Checks whether a guarded secret currently holds a valid time-bounded approval for this client and directory. */
export async function hasTemporaryAccess(
  name: string,
  scope: { client?: string | undefined; cwd?: string | undefined; signal?: AbortSignal | undefined; reason?: string | undefined },
  signal?: AbortSignal,
  reason?: string,
): Promise<boolean> {
  return withKey(() => {
    const vault = readVault();
    const entry = vault.entries[name];
    if (!entry) return false;
    const now = Date.now();
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= now) return false;
    if (!(entry.confirm ?? true)) return true;
    const grants = readEntryGrants(name, entry);
    const rawClient = scope.client ?? "";
    const wantClient = normalizeGrantClient(rawClient);
    const wantCwd = normalizeScopeCwd(scope.cwd ?? ".");
    const matched = grants.some(
      (g) =>
        Date.parse(g.until) > now &&
        (g.client === rawClient || normalizeGrantClient(g.client) === wantClient) &&
        (g.cwd === wantCwd || normalizeScopeCwd(g.cwd) === wantCwd),
    );
    if (!matched) return false;
    // Verify the authenticated ciphertext so a forged or reordered grant block in vault.json cannot pass.
    const key = masterKey(vault);
    try {
      unseal(key, name, entry);
      return true;
    } finally {
      releaseMasterKey(key);
    }
  }, signal ?? scope.signal, reason ?? scope.reason);
}

/** Grants temporary approval bound into GCM AAD for a specific client and working directory without evicting other scopes. */
export async function grantTemporaryAccess(
  names: string[],
  scope: { client?: string | undefined; cwd?: string | undefined; signal?: AbortSignal | undefined; reason?: string | undefined },
  durationMs = 15 * 60_000,
  signal?: AbortSignal,
  reason?: string,
): Promise<void> {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new Error("Grant duration must be a positive number of milliseconds.");
  }
  return withKey(() => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const key = masterKey(vault);
    try {
      const now = Date.now();
      const grant: AllowGrant = {
        until: new Date(now + durationMs).toISOString(),
        client: normalizeGrantClient(scope.client),
        cwd: normalizeScopeCwd(scope.cwd ?? "."),
      };
      let changed = false;
      for (const name of names) {
        const entry = vault.entries[name];
        if (!entry) continue;
        const value = unseal(key, name, entry);
        const confirm = entry.confirm ?? true;
        const existing = readEntryGrants(name, entry);
        const nextGrants = canonicalizeGrants(existing, now, grant);
        const allows = applyGrants(entry, nextGrants);
        Object.assign(entry, seal(key, name, value, { confirm, expiresAt: entry.expiresAt, ...(allows ? { allows } : {}) }));
        changed = true;
      }
      if (changed || purged) writeVault(vault, { keepPrev: !purged });
    } finally {
      releaseMasterKey(key);
    }
  }, signal ?? scope.signal, reason ?? scope.reason);
}

/** Revokes a specific temporary grant (when `target` is given) or all grants on `name`, re-sealing AAD cleanly. */
export async function revokeTemporaryAccess(
  name: string,
  target?: { client: string; cwd: string },
  signal?: AbortSignal,
  reason?: string,
): Promise<boolean> {
  return withKey(() => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const entry = vault.entries[name];
    if (!entry) {
      if (purged) writeVault(vault, { keepPrev: false });
      return false;
    }
    const now = Date.now();
    const existing = readEntryGrants(name, entry);
    const active = existing.filter((g) => Date.parse(g.until) > now);
    if (active.length === 0) {
      if (purged) writeVault(vault, { keepPrev: false });
      return false;
    }
    let remaining: AllowGrant[];
    if (target) {
      const wantClient = normalizeGrantClient(target.client);
      const wantCwd = normalizeScopeCwd(target.cwd);
      remaining = active.filter(
        (g) =>
          !(
            (g.client === target.client || normalizeGrantClient(g.client) === wantClient) &&
            (g.cwd === target.cwd || normalizeScopeCwd(g.cwd) === wantCwd)
          ),
      );
      if (remaining.length === active.length) {
        if (purged) writeVault(vault, { keepPrev: false });
        return false;
      }
    } else {
      remaining = [];
    }
    const key = masterKey(vault);
    try {
      const value = unseal(key, name, entry);
      const nextGrants = canonicalizeGrants(remaining, now);
      const allows = applyGrants(entry, nextGrants);
      Object.assign(entry, seal(key, name, value, { confirm: entry.confirm ?? true, expiresAt: entry.expiresAt, ...(allows ? { allows } : {}) }));
      writeVault(vault, { keepPrev: false });
      return true;
    } finally {
      releaseMasterKey(key);
    }
  }, signal, reason);
}

/** Revokes every active temporary grant across all secrets in the vault. Returns how many secrets were affected. */
export async function revokeAllTemporaryAccess(signal?: AbortSignal, reason?: string): Promise<number> {
  return withKey(() => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const now = Date.now();
    const affected: Array<[string, StoredEntry]> = [];
    for (const [name, entry] of Object.entries(vault.entries)) {
      const existing = readEntryGrants(name, entry);
      if (existing.some((g) => Date.parse(g.until) > now)) {
        affected.push([name, entry]);
      }
    }
    if (affected.length === 0) {
      if (purged) writeVault(vault, { keepPrev: false });
      return 0;
    }
    const key = masterKey(vault);
    try {
      for (const [name, entry] of affected) {
        const value = unseal(key, name, entry);
        applyGrants(entry, []);
        Object.assign(entry, seal(key, name, value, { confirm: entry.confirm ?? true, expiresAt: entry.expiresAt }));
      }
      writeVault(vault, { keepPrev: false });
      return affected.length;
    } finally {
      releaseMasterKey(key);
    }
  }, signal, reason);
}

export interface NewSecret {
  name: string;
  value: string;
  purpose?: string | undefined;
  group?: string | undefined;
  client?: string | undefined;
  expiresAt: string | null;
  confirm?: boolean | undefined;
  clearLastUsedAt?: boolean | undefined;
}

export interface BatchResult {
  added: string[];
  replaced: string[];
  /** Left alone because the name already exists and `overwrite` was not set. */
  skipped: string[];
  /** For each stored name, the already-stored secrets that hold the same value. */
  duplicates: Record<string, string[]>;
}

function isSecurityTightening(
  name: string,
  previous: StoredEntry,
  next: { confirm: boolean; expiresAt: string | null },
  nowMs = Date.now(),
): boolean {
  const prevConfirm = previous.confirm ?? true;
  if (next.confirm && !prevConfirm) return true;
  if (
    next.expiresAt !== null &&
    (previous.expiresAt === null || Date.parse(next.expiresAt) < Date.parse(previous.expiresAt))
  ) {
    return true;
  }
  const prevGrants = readEntryGrants(name, previous);
  if (prevGrants.some((g) => Date.parse(g.until) > nowMs)) return true;
  return false;
}

/**
 * Stores any number of secrets under one lock, one unlock and one write, so a batch costs a
 * single Windows Hello gesture. With `dryRun` nothing is written and the result says what would happen.
 */
export async function setSecrets(
  items: NewSecret[],
  options: {
    overwrite?: boolean | undefined;
    /** When provided with overwrite=true, only names in this set may replace an already-stored entry. */
    allowedOverwrite?: ReadonlySet<string> | undefined;
    dryRun?: boolean | undefined;
    signal?: AbortSignal | undefined;
    reason?: string | undefined;
  } = {},
): Promise<BatchResult> {
  if (options.dryRun) {
    return withLock(() => {
      const vault = readVault();
      const nowMs = Date.now();
      const result: BatchResult = { added: [], replaced: [], skipped: [], duplicates: {} };
      let key: Buffer | undefined;
      const ephemeralBatchKey = randomBytes(32);
      try {
        // Compute duplicate fingerprints when the key is already available (unlocked vault or cached unlock),
        // without forcing a Windows Hello / passphrase prompt or minting a new key solely for a dry-run preview.
        // When locked or not yet initialized, still detect intra-batch duplicates via ephemeral per-call HMAC.
        let stored: string | null = null;
        try {
          stored = keyringEntry().getPassword();
        } catch {
          stored = null;
        }
        const mode = lockModeOf(stored);
        if (mode !== "none") {
          key = cachedKey();
        } else if (stored) {
          key = masterKey(vault);
        }

        const activeItems: Array<{ item: NewSecret; replacing: boolean; tag: string }> = [];
        const replacedNames = new Set<string>();
        for (const item of items) {
          const rawPrevious = vault.entries[item.name];
          const previous = rawPrevious && !isExpired(rawPrevious, nowMs) ? rawPrevious : undefined;
          const canOverwrite =
            options.overwrite !== false && (!options.allowedOverwrite || options.allowedOverwrite.has(item.name));
          if (previous && !canOverwrite) {
            result.skipped.push(item.name);
            continue;
          }
          const tag = key
            ? fingerprint(key, item.value)
            : createHmac("sha256", ephemeralBatchKey).update(item.value, "utf8").digest("base64url").slice(0, 22);
          activeItems.push({ item, replacing: Boolean(previous), tag });
          if (previous) replacedNames.add(item.name);
        }

        const byTag = new Map<string, string[]>();
        const addTag = (tag: string, name: string) => {
          const existing = byTag.get(tag);
          if (!existing) byTag.set(tag, [name]);
          else if (!existing.includes(name)) existing.push(name);
        };

        if (key) {
          for (const [name, entry] of Object.entries(vault.entries)) {
            if (isExpired(entry, nowMs) || replacedNames.has(name)) continue;
            if (entry.fp) addTag(entry.fp, name);
          }
        }
        for (const { item, tag } of activeItems) {
          addTag(tag, item.name);
        }
        for (const { item, replacing, tag } of activeItems) {
          const same = (byTag.get(tag) ?? []).filter((other) => other !== item.name);
          if (same.length > 0) result.duplicates[item.name] = same;
          (replacing ? result.replaced : result.added).push(item.name);
        }
        return result;
      } finally {
        zeroize(ephemeralBatchKey);
        releaseMasterKey(key);
      }
    });
  }

  return withKey(() => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const key = masterKey(vault);
    try {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const result: BatchResult = { added: [], replaced: [], skipped: [], duplicates: {} };
      let tightened = false;

      const activeItems: Array<{ item: NewSecret; fp: string }> = [];
      const replacedNames = new Set<string>();
      for (const item of items) {
        const previous = vault.entries[item.name];
        const canOverwrite =
          options.overwrite !== false && (!options.allowedOverwrite || options.allowedOverwrite.has(item.name));
        if (previous && !canOverwrite) {
          result.skipped.push(item.name);
          continue;
        }
        activeItems.push({ item, fp: fingerprint(key, item.value) });
        if (previous) replacedNames.add(item.name);
      }

      const fingerprints = new Map<string, string[]>();
      const addFp = (fp: string, name: string) => {
        const existing = fingerprints.get(fp);
        if (!existing) fingerprints.set(fp, [name]);
        else if (!existing.includes(name)) existing.push(name);
      };
      for (const [name, entry] of Object.entries(vault.entries)) {
        if (replacedNames.has(name)) continue;
        if (entry.fp) addFp(entry.fp, name);
      }
      for (const { item, fp } of activeItems) {
        addFp(fp, item.name);
      }

      for (const { item, fp } of activeItems) {
        const previous = vault.entries[item.name];
        const same = (fingerprints.get(fp) ?? []).filter((other) => other !== item.name);
        if (same.length > 0) result.duplicates[item.name] = same;
        (previous ? result.replaced : result.added).push(item.name);
        if (options.dryRun) continue;
        const confirm = item.confirm ?? true;
        if (previous && isSecurityTightening(item.name, previous, { confirm, expiresAt: item.expiresAt }, nowMs)) {
          tightened = true;
        }
        const entry: StoredEntry = {
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
          expiresAt: item.expiresAt,
          confirm,
          fp,
          ...seal(key, item.name, item.value, { confirm, expiresAt: item.expiresAt }),
        };
        if (previous?.lastUsedAt && !item.clearLastUsedAt) entry.lastUsedAt = previous.lastUsedAt;
        if (item.purpose) entry.purpose = item.purpose;
        const group = item.group !== undefined ? normalizeGroup(item.group) : previous?.group;
        if (group) entry.group = group;
        if (item.client) entry.client = formatClientName(item.client) ?? item.client;
        vault.entries[item.name] = entry;
      }
      if (!options.dryRun && (result.added.length + result.replaced.length > 0 || purged)) {
        writeVault(vault, { keepPrev: !purged && !tightened });
      }
      return result;
    } finally {
      releaseMasterKey(key);
    }
  }, options.signal, options.reason);
}

export async function setSecret(
  name: string,
  value: string,
  options: {
    purpose?: string | undefined;
    group?: string | undefined;
    client?: string | undefined;
    expiresAt: string | null;
    confirm?: boolean | undefined;
    clearLastUsedAt?: boolean | undefined;
    signal?: AbortSignal | undefined;
    reason?: string | undefined;
  },
): Promise<SecretMeta> {
  const { signal, reason, ...item } = options;
  await setSecrets([{ name, value, ...item }], { signal, reason });
  return (await getMeta(name))!;
}

/** Decrypts the named secrets and stamps their last use. Throws listing every missing name at once. */
export async function revealSecrets(names: string[], signal?: AbortSignal, reason?: string): Promise<Map<string, string>> {
  return withKey(() => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const missing = names.filter((name) => !vault.entries[name]);
    if (missing.length > 0) {
      if (purged) writeVault(vault, { keepPrev: false });
      throw new Error(`Not stored or expired: ${missing.join(", ")}`);
    }
    const key = masterKey(vault);
    try {
      const now = new Date().toISOString();
      const values = new Map<string, string>();
      for (const name of names) {
        const entry = vault.entries[name]!;
        const plain = unseal(key, name, entry);
        values.set(name, plain);
        entry.lastUsedAt = now;
        entry.fp ??= fingerprint(key, plain);
        if (entry.aad !== 3) {
          const active = canonicalizeGrants(readEntryGrants(name, entry));
          const allows = applyGrants(entry, active);
          Object.assign(
            entry,
            seal(key, name, plain, {
              confirm: entry.confirm ?? true,
              expiresAt: entry.expiresAt,
              ...(allows ? { allows } : {}),
            }),
          );
        }
      }
      writeVault(vault, { keepPrev: !purged });
      return values;
    } finally {
      releaseMasterKey(key);
    }
  }, signal, reason);
}

export async function deleteSecret(name: string): Promise<boolean> {
  return withLock(() => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const existed = name in vault.entries;
    if (existed) delete vault.entries[name];
    if (existed || purged) {
      writeVault(vault, { keepPrev: false });
    }
    return existed;
  });
}

/** Deletes multiple secrets under a single vault lock. Returns the names that actually existed and were removed. */
export async function deleteSecrets(names: string[]): Promise<string[]> {
  const unique = [...new Set(names)];
  return withLock(() => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const deleted: string[] = [];
    for (const name of unique) {
      if (name in vault.entries) {
        delete vault.entries[name];
        deleted.push(name);
      }
    }
    if (deleted.length > 0 || purged) {
      writeVault(vault, { keepPrev: false });
    }
    return deleted;
  });
}

/** Decrypts one value for the user's own viewing in the manager window; does not count as a use. */
export async function peekSecret(name: string, signal?: AbortSignal, reason?: string): Promise<string> {
  return withKey(() => {
    const vault = readVault();
    const entry = vault.entries[name];
    if (!entry || (entry.expiresAt && Date.parse(entry.expiresAt) <= Date.now())) throw new Error(`Not stored or expired: ${name}`);
    const key = masterKey(vault);
    try {
      return unseal(key, name, entry);
    } finally {
      releaseMasterKey(key);
    }
  }, signal, reason);
}

/** Decrypts every live secret for the user's own local viewing/export; does not stamp lastUsedAt. */
export async function dumpSecrets(signal?: AbortSignal, reason?: string): Promise<Array<SecretMeta & { value: string }>> {
  return withKey(() => {
    const vault = readVault();
    if (purgeExpired(vault)) writeVault(vault, { keepPrev: false });
    const entries = Object.entries(vault.entries);
    if (entries.length === 0 && !vaultLocked()) return [];
    const key = masterKey(vault);
    try {
      const now = Date.now();
      return entries
        .map(([name, entry]) => ({ ...toMeta(name, entry, now), value: unseal(key, name, entry) }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } finally {
      releaseMasterKey(key);
    }
  }, signal, reason);
}

export async function updateSecret(
  name: string,
  changes: { value?: string; purpose?: string; group?: string; confirm?: boolean; expiresAt?: string | null },
  signal?: AbortSignal,
  reason?: string,
): Promise<SecretMeta> {
  if (changes.value === undefined && changes.confirm === undefined && changes.expiresAt === undefined) {
    const fast = await withLock((): SecretMeta | undefined => {
      const vault = readVault();
      const purged = purgeExpired(vault);
      const entry = vault.entries[name];
      if (!entry) {
        if (purged) writeVault(vault, { keepPrev: false });
        throw new Error(`Not stored or expired: ${name}`);
      }
      if (entry.aad !== 3 || typeof entry.fp !== "string" || !entry.fp) {
        if (purged) writeVault(vault, { keepPrev: false });
        return undefined;
      }
      if (changes.purpose !== undefined) {
        if (changes.purpose) entry.purpose = changes.purpose;
        else delete entry.purpose;
      }
      if (changes.group !== undefined) {
        const group = normalizeGroup(changes.group);
        if (group) entry.group = group;
        else delete entry.group;
      }
      entry.updatedAt = new Date().toISOString();
      writeVault(vault, { keepPrev: !purged });
      return toMeta(name, entry);
    });
    if (fast !== undefined) return fast;
  }

  return withKey(() => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const entry = vault.entries[name];
    if (!entry) {
      if (purged) writeVault(vault, { keepPrev: false });
      throw new Error(`Not stored or expired: ${name}`);
    }
    const key = masterKey(vault);
    try {
      const currentValue = unseal(key, name, entry);
      const nextValue = changes.value ?? currentValue;
      const prevConfirm = entry.confirm ?? true;
      const prevExpires = entry.expiresAt;
      const hadGrants = readEntryGrants(name, entry).length > 0;
      const tighteningConfirm = changes.confirm === true && !prevConfirm;
      const clearedGrants = changes.confirm === true && hadGrants;
      const tighteningExpiry =
        changes.expiresAt !== undefined &&
        changes.expiresAt !== null &&
        (prevExpires === null || Date.parse(changes.expiresAt) < Date.parse(prevExpires));

      if (changes.confirm !== undefined) {
        entry.confirm = changes.confirm;
        delete entry.allow;
        delete entry.allows;
      }
      if (changes.expiresAt !== undefined) entry.expiresAt = changes.expiresAt;
      if (changes.purpose !== undefined) {
        if (changes.purpose) entry.purpose = changes.purpose;
        else delete entry.purpose;
      }
      if (changes.group !== undefined) {
        const group = normalizeGroup(changes.group);
        if (group) entry.group = group;
        else delete entry.group;
      }
      entry.fp = fingerprint(key, nextValue);
      const confirm = entry.confirm ?? true;
      const active = canonicalizeGrants(readEntryGrants(name, entry));
      const allows = applyGrants(entry, active);
      Object.assign(entry, seal(key, name, nextValue, { confirm, expiresAt: entry.expiresAt, ...(allows ? { allows } : {}) }));
      entry.updatedAt = new Date().toISOString();
      const keepPrev = !purged && !tighteningConfirm && !clearedGrants && !tighteningExpiry;
      writeVault(vault, { keepPrev });
      return toMeta(name, entry);
    } finally {
      releaseMasterKey(key);
    }
  }, signal, reason);
}

/**
 * Updates metadata and/or confirmation/expiry policy across multiple secrets under a single vault lock
 * and atomic write. Skips Windows Hello/passphrase unlock whenever no entry requires AAD re-sealing.
 * Missing or expired names are ignored; returns the names that were updated.
 */
export async function updateSecrets(
  names: string[],
  changes: { purpose?: string; group?: string; confirm?: boolean; expiresAt?: string | null },
  signal?: AbortSignal,
  reason?: string,
): Promise<string[]> {
  const unique = [...new Set(names)];
  if (
    unique.length === 0 ||
    (changes.purpose === undefined &&
      changes.group === undefined &&
      changes.confirm === undefined &&
      changes.expiresAt === undefined)
  ) {
    return [];
  }

  const entryNeedsReseal = (name: string, entry: StoredEntry): boolean => {
    if (entry.aad !== 3 || typeof entry.fp !== "string" || !entry.fp) return true;
    const prevConfirm = entry.confirm ?? true;
    if (changes.confirm !== undefined && changes.confirm !== prevConfirm) return true;
    if (changes.confirm !== undefined && readEntryGrants(name, entry).length > 0) return true;
    if (changes.expiresAt !== undefined && changes.expiresAt !== entry.expiresAt) return true;
    return false;
  };

  const fast = await withLock((): string[] | undefined => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const targets = unique.filter((name) => name in vault.entries);
    if (targets.length === 0) {
      if (purged) writeVault(vault, { keepPrev: false });
      return [];
    }
    if (targets.some((name) => entryNeedsReseal(name, vault.entries[name]!))) {
      if (purged) writeVault(vault, { keepPrev: false });
      return undefined;
    }
    const now = new Date().toISOString();
    for (const name of targets) {
      const entry = vault.entries[name]!;
      if (changes.purpose !== undefined) {
        if (changes.purpose) entry.purpose = changes.purpose;
        else delete entry.purpose;
      }
      if (changes.group !== undefined) {
        const group = normalizeGroup(changes.group);
        if (group) entry.group = group;
        else delete entry.group;
      }
      entry.updatedAt = now;
    }
    writeVault(vault, { keepPrev: !purged });
    return targets;
  });
  if (fast !== undefined) return fast;

  return withKey(() => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const targets = unique.filter((name) => name in vault.entries);
    if (targets.length === 0) {
      if (purged) writeVault(vault, { keepPrev: false });
      return [];
    }
    const key = masterKey(vault);
    try {
      const now = new Date().toISOString();
      let keepPrev = !purged;
      for (const name of targets) {
        const entry = vault.entries[name]!;
        const prevConfirm = entry.confirm ?? true;
        const prevExpires = entry.expiresAt;
        const hadGrants = readEntryGrants(name, entry).length > 0;
        const tighteningConfirm = changes.confirm === true && !prevConfirm;
        const clearedGrants = changes.confirm === true && hadGrants;
        const tighteningExpiry =
          changes.expiresAt !== undefined &&
          changes.expiresAt !== null &&
          (prevExpires === null || Date.parse(changes.expiresAt) < Date.parse(prevExpires));
        if (tighteningConfirm || clearedGrants || tighteningExpiry) {
          keepPrev = false;
        }
        const needsReseal = entryNeedsReseal(name, entry);
        if (changes.purpose !== undefined) {
          if (changes.purpose) entry.purpose = changes.purpose;
          else delete entry.purpose;
        }
        if (changes.group !== undefined) {
          const group = normalizeGroup(changes.group);
          if (group) entry.group = group;
          else delete entry.group;
        }
        if (needsReseal) {
          const currentValue = unseal(key, name, entry);
          if (changes.confirm !== undefined) {
            entry.confirm = changes.confirm;
            delete entry.allow;
            delete entry.allows;
          }
          if (changes.expiresAt !== undefined) entry.expiresAt = changes.expiresAt;
          entry.fp = fingerprint(key, currentValue);
          const confirm = entry.confirm ?? true;
          const active = canonicalizeGrants(readEntryGrants(name, entry));
          const allows = applyGrants(entry, active);
          Object.assign(
            entry,
            seal(key, name, currentValue, { confirm, expiresAt: entry.expiresAt, ...(allows ? { allows } : {}) }),
          );
        }
        entry.updatedAt = now;
      }
      writeVault(vault, { keepPrev });
      return targets;
    } finally {
      releaseMasterKey(key);
    }
  }, signal, reason);
}

/** Moves a secret to a new name, keeping its value and settings. Temporary approvals do not carry over. */
export async function renameSecret(from: string, to: string, signal?: AbortSignal, reason?: string): Promise<SecretMeta> {
  return withKey(() => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const entry = vault.entries[from];
    if (!entry) throw new Error(`Not stored or expired: ${from}`);
    if (from === to) return toMeta(from, entry);
    if (vault.entries[to]) throw new Error(`${to} already exists.`);
    const hadGrants = readEntryGrants(from, entry).length > 0;
    const key = masterKey(vault);
    try {
      const { allow: _allow, allows: _allows, salt: _salt, aad: _aad, iv: _iv, tag: _tag, data: _data, ...kept } = entry;
      const confirm = entry.confirm ?? true;
      vault.entries[to] = {
        ...kept,
        confirm,
        updatedAt: new Date().toISOString(),
        ...seal(key, to, unseal(key, from, entry), { confirm, expiresAt: entry.expiresAt }),
      };
      delete vault.entries[from];
      writeVault(vault, { keepPrev: !purged && !hadGrants });
      return toMeta(to, vault.entries[to]!);
    } finally {
      releaseMasterKey(key);
    }
  }, signal, reason);
}

/** Thrown by `saveSecretAtomic` when creating or renaming collides with an already-stored secret. */
export class SecretExistsError extends Error {
  readonly code = "SECRET_EXISTS";
  readonly secretName: string;

  constructor(name: string, message?: string) {
    super(message ?? `${name} already exists.`);
    this.name = "SecretExistsError";
    this.secretName = name;
  }
}

export interface AtomicSaveInput {
  name: string;
  newName?: string | undefined;
  value?: string | undefined;
  purpose?: string | undefined;
  group?: string | undefined;
  expiresAt?: string | null | undefined;
  confirm: boolean;
  overwrite?: boolean | undefined;
  create?: boolean | undefined;
  client?: string | undefined;
  reason?: string | undefined;
}

export interface AtomicSaveResult {
  meta: SecretMeta;
  renamed: boolean;
  stored: boolean;
  changed: string[];
}

/**
 * Atomically creates, updates, replaces, and/or renames a secret in a single vault lock + unlock + write.
 * Validates collisions, non-empty values for creates, target name validity, AAD v3 re-sealing,
 * `lastUsedAt` preservation, and security-tightening rollback protection.
 */
export async function saveSecretAtomic(input: AtomicSaveInput, signal?: AbortSignal, reason?: string): Promise<AtomicSaveResult> {
  const name = normalizeName(input.name);
  const targetName = input.newName !== undefined ? normalizeName(input.newName) : name;
  const renaming = targetName !== name;
  const effectiveReason = reason ?? input.reason;

  if (!renaming && !input.create && input.value === undefined) {
    const fast = await withLock((): AtomicSaveResult | undefined => {
      const vault = readVault();
      const purged = purgeExpired(vault);
      const existing = vault.entries[name];
      if (!existing) {
        if (purged) writeVault(vault, { keepPrev: false });
        throw new Error(`Not stored or expired: ${name}`);
      }
      const prevConfirm = existing.confirm ?? true;
      const metadataOnly =
        existing.aad === 3 &&
        typeof existing.fp === "string" &&
        existing.fp.length > 0 &&
        input.confirm === prevConfirm &&
        (input.expiresAt === undefined || input.expiresAt === existing.expiresAt);
      if (!metadataOnly) {
        if (purged) writeVault(vault, { keepPrev: false });
        return undefined;
      }

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const prevPurpose = existing.purpose;
      const nextPurpose = input.purpose !== undefined ? input.purpose.trim() || undefined : prevPurpose;
      const prevGroup = existing.group;
      const nextGroup = input.group !== undefined ? normalizeGroup(input.group) : prevGroup;

      const changed: string[] = [];
      if (input.purpose !== undefined && (nextPurpose ?? "") !== (prevPurpose ?? "")) {
        changed.push("purpose");
      }
      if (input.group !== undefined && (nextGroup ?? "") !== (prevGroup ?? "")) {
        changed.push(`group=${nextGroup ?? ""}`);
      }

      if (nextPurpose) existing.purpose = nextPurpose;
      else delete existing.purpose;
      if (nextGroup) existing.group = nextGroup;
      else delete existing.group;
      if (!existing.client && input.client) {
        existing.client = formatClientName(input.client) ?? input.client;
      }
      existing.updatedAt = now;

      writeVault(vault, { keepPrev: !purged });
      return {
        meta: toMeta(name, existing, nowMs),
        renamed: false,
        stored: false,
        changed,
      };
    });
    if (fast !== undefined) return fast;
  }

  return withKey(() => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const existing = vault.entries[name];

    if (input.create && !renaming && existing && !input.overwrite) {
      throw new SecretExistsError(name);
    }
    if (renaming) {
      if (!existing) throw new Error(`Not stored or expired: ${name}`);
      if (vault.entries[targetName]) throw new SecretExistsError(targetName);
    }

    const hasValue = typeof input.value === "string" && input.value.trim().length > 0;
    if (input.value !== undefined && !hasValue) {
      throw new Error("Value required.");
    }
    if ((!existing || input.create) && !hasValue) {
      throw new Error("Value required.");
    }

    const key = masterKey(vault);
    try {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const stored = hasValue;
      const nextValue = hasValue ? input.value! : unseal(key, name, existing!);

      const prevConfirm = existing ? (existing.confirm ?? true) : true;
      const nextConfirm = input.confirm;
      const prevExpires = existing?.expiresAt ?? null;
      const nextExpiresAt = input.expiresAt !== undefined ? input.expiresAt : prevExpires;
      const prevPurpose = existing?.purpose;
      const nextPurpose = input.purpose !== undefined ? input.purpose.trim() || undefined : prevPurpose;
      const prevGroup = existing?.group;
      const nextGroup = input.group !== undefined ? normalizeGroup(input.group) : prevGroup;
      const nextClient =
        existing?.client ?? (input.client ? (formatClientName(input.client) ?? input.client) : undefined);

      const prevGrants = existing ? readEntryGrants(name, existing) : [];
      const hadActiveGrants = prevGrants.some((g) => Date.parse(g.until) > nowMs);
      const dropGrants = !existing || renaming || stored || nextConfirm !== prevConfirm;
      const nextGrants = dropGrants ? [] : canonicalizeGrants(prevGrants, nowMs);
      const allows = nextGrants.length > 0 ? nextGrants : undefined;

      const tighteningConfirm = existing !== undefined && nextConfirm === true && !prevConfirm;
      const tighteningExpiry =
        existing !== undefined &&
        nextExpiresAt !== null &&
        (prevExpires === null || Date.parse(nextExpiresAt) < Date.parse(prevExpires));
      const clearedActiveGrants = dropGrants && hadActiveGrants;
      const keepPrev = !purged && !tighteningConfirm && !tighteningExpiry && !clearedActiveGrants;

      const changed: string[] = [];
      if (existing) {
        if (nextConfirm !== prevConfirm) changed.push(`confirm=${nextConfirm}`);
        if (input.expiresAt !== undefined && nextExpiresAt !== prevExpires) {
          changed.push(`expiresAt=${nextExpiresAt ?? "never"}`);
        }
        if (input.purpose !== undefined && (nextPurpose ?? "") !== (prevPurpose ?? "")) {
          changed.push("purpose");
        }
        if (input.group !== undefined && (nextGroup ?? "") !== (prevGroup ?? "")) {
          changed.push(`group=${nextGroup ?? ""}`);
        }
      }

      const nextEntry: StoredEntry = {
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        expiresAt: nextExpiresAt,
        confirm: nextConfirm,
        fp: fingerprint(key, nextValue),
        ...(allows ? { allows } : {}),
        ...seal(key, targetName, nextValue, {
          confirm: nextConfirm,
          expiresAt: nextExpiresAt,
          ...(allows ? { allows } : {}),
        }),
      };
      if (existing?.lastUsedAt) nextEntry.lastUsedAt = existing.lastUsedAt;
      if (nextPurpose) nextEntry.purpose = nextPurpose;
      if (nextGroup) nextEntry.group = nextGroup;
      if (nextClient) nextEntry.client = nextClient;

      if (renaming) {
        delete vault.entries[name];
      }
      vault.entries[targetName] = nextEntry;
      writeVault(vault, { keepPrev });

      return {
        meta: toMeta(targetName, nextEntry, nowMs),
        renamed: renaming,
        stored,
        changed,
      };
    } finally {
      releaseMasterKey(key);
    }
  }, signal, effectiveReason);
}

const STALE_VAULT_COPY_PATTERNS = [
  /^vault[.-].*(bak|backup)/i,
  /^vault\.json\.\d+\.[0-9a-f]+\.tmp$/,
  /^vault\.json\.damaged-/i,
];

const PROTECTED_VAULT_FILES = new Set([
  "vault.json",
  "vault.json.prev",
  "vault.lock",
  "activity.jsonl",
  "relock.epoch",
  "runtime-state.json",
  "ui-prefs.json",
  "ui-state.json",
]);

/** Lists and safely deletes stale vault copies in `dataDir()`. Returns the basenames actually removed. */
export function cleanStaleVaultCopies(): string[] {
  const dir = dataDir();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (PROTECTED_VAULT_FILES.has(name.toLowerCase())) continue;
    if (!STALE_VAULT_COPY_PATTERNS.some((re) => re.test(name))) continue;
    const fullPath = join(dir, name);
    try {
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      removeFile(fullPath);
      if (!existsSync(fullPath)) removed.push(name);
    } catch {
      // Skip files that disappeared or cannot be removed.
    }
  }
  return removed.sort();
}

// Legacy v1 scrypt backup parameters (kept read-only for backward-compatible import).
const EXPORT_V1_AAD = Buffer.from("hushkey-export-v1");

function legacyScryptKey(passphrase: string, salt: Buffer, params: { N: number; r: number; p: number }): Buffer {
  return scryptSync(passphrase.normalize("NFKC"), salt, 32, { ...params, maxmem: 256 * 1024 * 1024 });
}

type ExportedSecret = Omit<SecretMeta, "name" | "lastUsedAt" | "allowedUntil" | "grants" | "duplicateOf"> & { value: string };

async function collectExportEntries(reason?: string, signal?: AbortSignal): Promise<Record<string, ExportedSecret>> {
  return withKey(() => {
    const vault = readVault();
    purgeExpired(vault);
    const key = masterKey(vault);
    try {
      const entries: Record<string, ExportedSecret> = {};
      for (const [name, entry] of Object.entries(vault.entries)) {
        const { name: _name, lastUsedAt: _used, allowedUntil: _allowed, grants: _grants, ...meta } = toMeta(name, entry);
        entries[name] = { ...meta, value: unseal(key, name, entry) };
      }
      return entries;
    } finally {
      releaseMasterKey(key);
    }
  }, signal, reason);
}

/** Returns v2 passphrase backup file contents (Argon2id + HKDF-SHA-512 + AES-256-GCM, full header bound in AAD). */
export async function exportVault(passphrase: string, reason?: string, signal?: AbortSignal): Promise<{ file: string; count: number }> {
  const plain = await collectExportEntries(reason, signal);
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const header = {
    format: "hushkey-export" as const,
    version: 2 as const,
    mode: "passphrase" as const,
    suite: CRYPTO_SUITE,
    kdf: {
      name: "argon2id" as const,
      memory: ARGON2_PARAMS.memory,
      passes: ARGON2_PARAMS.passes,
      parallelism: ARGON2_PARAMS.parallelism,
      salt: salt.toString("base64"),
    },
    cipher: "aes-256-gcm" as const,
  };
  const aad = Buffer.from(JSON.stringify(header));
  const kdfKey = derivePassphraseKey(passphrase, salt, ARGON2_PARAMS);
  let encKey: Buffer | undefined;
  try {
    encKey = Buffer.from(hkdfSync("sha512", kdfKey, salt, aad, 32));
    const cipher = createCipheriv("aes-256-gcm", encKey, iv, { authTagLength: 16 });
    cipher.setAAD(aad);
    const data = Buffer.concat([cipher.update(JSON.stringify(plain), "utf8"), cipher.final()]);
    const file = JSON.stringify(
      {
        ...header,
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        data: data.toString("base64"),
      },
      null,
      2,
    );
    return { file, count: Object.keys(plain).length };
  } finally {
    zeroize(kdfKey, encKey);
  }
}

/** Returns v2 post-quantum asymmetric backup (ML-KEM-1024 + HKDF-SHA-512 + AES-256-GCM, optionally signed with ML-DSA-87). */
export async function exportVaultPqc(
  recipient: PqcPublicBundle,
  signer?: PqcPrivateBundle,
  reason?: string,
  signal?: AbortSignal,
): Promise<{ file: string; count: number }> {
  const plain = await collectExportEntries(reason, signal);
  const file = sealPqcBackup(JSON.stringify(plain), recipient, signer);
  return { file, count: Object.keys(plain).length };
}

export class WrongPassphraseError extends Error {}

const isDate = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

/**
 * Checks one entry from a backup and keeps only the fields hushkey knows. Returns undefined for an
 * entry that is not shaped like one hushkey writes. A missing or odd `confirm` counts as "ask".
 */
function readExported(item: unknown): ExportedSecret | undefined {
  if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
  const e = item as Record<string, unknown>;
  if (typeof e.value !== "string" || e.value.length === 0) return undefined;
  if (e.expiresAt !== null && !isDate(e.expiresAt)) return undefined;
  for (const field of ["purpose", "client", "group"] as const) {
    if (e[field] !== undefined && (typeof e[field] !== "string" || (e[field] as string).length > 500)) return undefined;
  }
  const now = new Date().toISOString();
  return {
    value: e.value,
    ...(typeof e.purpose === "string" ? { purpose: e.purpose } : {}),
    ...(typeof e.client === "string" ? { client: e.client } : {}),
    ...(typeof e.group === "string" && normalizeGroup(e.group) ? { group: normalizeGroup(e.group)! } : {}),
    createdAt: isDate(e.createdAt) ? e.createdAt : now,
    updatedAt: isDate(e.updatedAt) ? e.updatedAt : now,
    expiresAt: e.expiresAt as string | null,
    confirm: e.confirm !== false,
  };
}

async function mergeImportedEntries(
  entries: Record<string, unknown>,
  options: {
    overwrite?: boolean | undefined;
    dryRun?: boolean | undefined;
    allowedOverwrite?: ReadonlySet<string> | undefined;
    reason?: string | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<{ added: string[]; replaced: string[]; skipped: string[]; invalid: string[]; turnsOffAsking: boolean }> {
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error("The backup holds no secrets list.");
  }
  if (options.dryRun) {
    return withLock(() => {
      const vault = readVault();
      const nowMs = Date.now();
      const result = { added: [] as string[], replaced: [] as string[], skipped: [] as string[], invalid: [] as string[], turnsOffAsking: false };
      for (const [rawName, raw] of Object.entries(entries)) {
        let name: string;
        try {
          name = normalizeName(rawName);
        } catch {
          result.invalid.push(rawName.slice(0, 64));
          continue;
        }
        const item = readExported(raw);
        if (!item) {
          result.invalid.push(name);
          continue;
        }
        const expired = item.expiresAt !== null && Date.parse(item.expiresAt) <= nowMs;
        const rawExisting = vault.entries[name];
        const existing = rawExisting && !isExpired(rawExisting, nowMs) ? rawExisting : undefined;
        const canOverwrite = Boolean(options.overwrite) && (!options.allowedOverwrite || options.allowedOverwrite.has(name));
        if (expired || (existing && !canOverwrite)) {
          result.skipped.push(name);
          continue;
        }
        if (existing) {
          result.replaced.push(name);
          if (existing.confirm !== false && item.confirm === false) result.turnsOffAsking = true;
        } else {
          result.added.push(name);
        }
      }
      return result;
    });
  }
  return withKey(() => {
    const vault = readVault();
    const purged = purgeExpired(vault);
    const key = masterKey(vault);
    try {
      const nowMs = Date.now();
      let tightened = false;
      const result = { added: [] as string[], replaced: [] as string[], skipped: [] as string[], invalid: [] as string[], turnsOffAsking: false };
      for (const [rawName, raw] of Object.entries(entries)) {
        let name: string;
        try {
          name = normalizeName(rawName);
        } catch {
          result.invalid.push(rawName.slice(0, 64));
          continue;
        }
        const item = readExported(raw);
        if (!item) {
          result.invalid.push(name);
          continue;
        }
        const expired = item.expiresAt !== null && Date.parse(item.expiresAt) <= Date.now();
        const existing = vault.entries[name];
        const canOverwrite = Boolean(options.overwrite) && (!options.allowedOverwrite || options.allowedOverwrite.has(name));
        if (expired || (existing && !canOverwrite)) {
          result.skipped.push(name);
          continue;
        }
        if (existing) {
          result.replaced.push(name);
          if (existing.confirm !== false && item.confirm === false) result.turnsOffAsking = true;
          if (isSecurityTightening(name, existing, { confirm: item.confirm, expiresAt: item.expiresAt }, nowMs)) {
            tightened = true;
          }
        } else {
          result.added.push(name);
        }
        const { value, ...meta } = item;
        vault.entries[name] = { ...meta, fp: fingerprint(key, value), ...seal(key, name, value, { confirm: meta.confirm, expiresAt: meta.expiresAt }) };
      }
      writeVault(vault, { keepPrev: !purged && !tightened });
      return result;
    } finally {
      releaseMasterKey(key);
    }
  }, options.signal, options.reason);
}

export interface BackupInspection {
  version: 1 | 2;
  mode: "passphrase" | "ml-kem-1024";
  suite: string;
  signed: boolean;
  recipientFingerprint?: string;
  signerFingerprint?: string;
}

/** Inspects a backup file header without decrypting it, so callers know whether to ask for a passphrase or PQC private key. */
export function inspectBackup(file: string): BackupInspection {
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(file) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
    parsed = raw as Record<string, unknown>;
  } catch {
    throw new Error("Not a hushkey backup file.");
  }
  if (parsed.format !== "hushkey-export") throw new Error("Not a hushkey backup file.");
  if (parsed.version === 1) {
    const kdf = parsed.kdf as Record<string, unknown> | undefined;
    if (parsed.cipher !== "aes-256-gcm" || !kdf || kdf.name !== "scrypt") {
      throw new Error("Unsupported v1 backup cipher or KDF.");
    }
    return { version: 1, mode: "passphrase", suite: "legacy-scrypt-v1", signed: false };
  }
  if (parsed.version === 2) {
    if (parsed.mode === "passphrase") {
      return {
        version: 2,
        mode: "passphrase",
        suite: typeof parsed.suite === "string" ? parsed.suite : CRYPTO_SUITE,
        signed: false,
      };
    }
    if (parsed.mode === "ml-kem-1024") {
      const sig = parsed.signature as Record<string, unknown> | undefined;
      const signed = Boolean(sig && typeof sig === "object" && typeof sig.value === "string" && sig.value.length > 0);
      return {
        version: 2,
        mode: "ml-kem-1024",
        suite: typeof parsed.suite === "string" ? parsed.suite : PQC_BACKUP_SUITE,
        signed,
        ...(typeof parsed.recipientFingerprint === "string" ? { recipientFingerprint: parsed.recipientFingerprint } : {}),
        ...(signed && typeof sig!.signerFingerprint === "string" ? { signerFingerprint: sig!.signerFingerprint } : {}),
      };
    }
  }
  throw new Error("Not a hushkey backup file.");
}

export async function importVault(
  file: string,
  passphrase: string,
  options: {
    overwrite?: boolean | undefined;
    dryRun?: boolean | undefined;
    allowedOverwrite?: ReadonlySet<string> | undefined;
    reason?: string | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<{
  added: string[];
  replaced: string[];
  skipped: string[];
  invalid: string[];
  turnsOffAsking?: boolean;
}> {
  let envelope: Record<string, unknown>;
  try {
    const raw = JSON.parse(file) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
    envelope = raw as Record<string, unknown>;
  } catch {
    throw new Error("Not a hushkey backup file.");
  }
  if (envelope.format !== "hushkey-export") throw new Error("Not a hushkey backup file.");

  let entries: Record<string, unknown>;

  if (envelope.version === 1) {
    if (envelope.cipher !== "aes-256-gcm") throw new Error("Unsupported backup cipher.");
    const kdf = envelope.kdf as Record<string, unknown> | undefined;
    if (!kdf || typeof kdf !== "object" || kdf.name !== "scrypt") throw new Error("Unsupported backup KDF.");
    const { N, r, p, salt } = kdf;
    if (
      typeof N !== "number" ||
      typeof r !== "number" ||
      typeof p !== "number" ||
      !Number.isInteger(N) ||
      !Number.isInteger(r) ||
      !Number.isInteger(p) ||
      N < 1024 ||
      (N & (N - 1)) !== 0 ||
      N > 1 << 20 ||
      r < 1 ||
      r > 16 ||
      p < 1 ||
      p > 4 ||
      typeof salt !== "string" ||
      typeof envelope.iv !== "string" ||
      typeof envelope.tag !== "string" ||
      typeof envelope.data !== "string"
    ) {
      throw new Error("Backup asks for unreasonable scrypt parameters.");
    }
    if (salt.length === 0 || salt.length > 128 || salt.length % 4 !== 0 || !STRICT_BASE64_RE.test(salt)) {
      throw new Error("Invalid backup salt.");
    }
    const saltBuf = Buffer.from(salt, "base64");
    if (saltBuf.length < 8 || saltBuf.length > 64) {
      throw new Error("Invalid backup salt.");
    }
    const ivBuf = Buffer.from(envelope.iv, "base64");
    const tagBuf = Buffer.from(envelope.tag, "base64");
    if (ivBuf.length !== 12 || tagBuf.length !== 16) {
      throw new Error("Invalid backup IV or authentication tag length.");
    }
    const key = legacyScryptKey(passphrase, saltBuf, { N, r, p });
    let plainBuf: Buffer | undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, ivBuf, { authTagLength: 16 });
      decipher.setAAD(EXPORT_V1_AAD);
      decipher.setAuthTag(tagBuf);
      plainBuf = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]);
      entries = JSON.parse(plainBuf.toString("utf8"));
    } catch {
      throw new WrongPassphraseError("Wrong passphrase, or the backup file was modified.");
    } finally {
      zeroize(key, plainBuf);
    }
  } else if (envelope.version === 2) {
    if (envelope.mode === "ml-kem-1024") {
      throw new Error("This backup is encrypted with ML-KEM-1024. Provide a PQC private key with `hushkey import --key <file>`.");
    }
    if (envelope.mode !== "passphrase") throw new Error("Unsupported v2 backup mode.");
    if (envelope.suite !== CRYPTO_SUITE) throw new Error("Unsupported v2 backup cryptographic suite.");
    if (envelope.cipher !== "aes-256-gcm") throw new Error("Unsupported backup cipher.");
    const kdf = envelope.kdf as Record<string, unknown> | undefined;
    if (!kdf || typeof kdf !== "object" || kdf.name !== "argon2id") throw new Error("Unsupported backup KDF.");
    const { memory, passes, parallelism, salt } = kdf;
    if (
      typeof memory !== "number" ||
      typeof passes !== "number" ||
      typeof parallelism !== "number" ||
      typeof salt !== "string" ||
      typeof envelope.iv !== "string" ||
      typeof envelope.tag !== "string" ||
      typeof envelope.data !== "string"
    ) {
      throw new Error("Malformed v2 backup envelope.");
    }
    if (salt.length === 0 || salt.length % 4 !== 0 || !STRICT_BASE64_RE.test(salt)) {
      throw new Error("Invalid backup salt.");
    }
    const saltBuf = Buffer.from(salt, "base64");
    if (saltBuf.length < 16 || saltBuf.length > 64) throw new Error("Invalid backup salt.");
    const ivBuf = Buffer.from(envelope.iv, "base64");
    const tagBuf = Buffer.from(envelope.tag, "base64");
    if (ivBuf.length !== 12 || tagBuf.length !== 16) {
      throw new Error("Invalid backup IV or authentication tag length.");
    }
    const header = {
      format: "hushkey-export" as const,
      version: 2 as const,
      mode: "passphrase" as const,
      suite: envelope.suite,
      kdf: {
        name: "argon2id" as const,
        memory,
        passes,
        parallelism,
        salt,
      },
      cipher: "aes-256-gcm" as const,
    };
    const aad = Buffer.from(JSON.stringify(header));
    // Parameter DoS checks inside derivePassphraseKey must propagate rather than turn into WrongPassphraseError.
    const kdfKey = derivePassphraseKey(passphrase, saltBuf, { memory, passes, parallelism });
    let encKey: Buffer | undefined;
    let plainBuf: Buffer | undefined;
    try {
      encKey = Buffer.from(hkdfSync("sha512", kdfKey, saltBuf, aad, 32));
      const decipher = createDecipheriv("aes-256-gcm", encKey, ivBuf, { authTagLength: 16 });
      decipher.setAAD(aad);
      decipher.setAuthTag(tagBuf);
      plainBuf = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]);
      entries = JSON.parse(plainBuf.toString("utf8"));
    } catch {
      throw new WrongPassphraseError("Wrong passphrase, or the backup file was modified.");
    } finally {
      zeroize(kdfKey, encKey, plainBuf);
    }
  } else {
    throw new Error("Not a hushkey backup file.");
  }

  const { added, replaced, skipped, invalid, turnsOffAsking } = await mergeImportedEntries(entries, {
    overwrite: options.overwrite,
    dryRun: options.dryRun,
    allowedOverwrite: options.allowedOverwrite,
    reason: options.reason,
    signal: options.signal,
  });
  return {
    added,
    replaced,
    skipped,
    invalid,
    ...(options.dryRun ? { turnsOffAsking } : {}),
  };
}

/** Restores secrets from a v2 post-quantum backup (ML-KEM-1024 + optional ML-DSA-87 signature verification). */
export async function importVaultPqc(
  file: string,
  privateBundle: PqcPrivateBundle,
  options: {
    overwrite?: boolean | undefined;
    dryRun?: boolean | undefined;
    allowedOverwrite?: ReadonlySet<string> | undefined;
    verifySigner?: PqcPublicBundle | undefined;
    reason?: string | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<{
  added: string[];
  replaced: string[];
  skipped: string[];
  invalid: string[];
  turnsOffAsking?: boolean;
  verifiedSigner?: string;
}> {
  const { plaintext, verifiedSigner } = openPqcBackup(file, privateBundle, options.verifySigner);
  let entries: Record<string, unknown>;
  try {
    entries = JSON.parse(plaintext) as Record<string, unknown>;
  } catch {
    throw new Error("The backup holds no secrets list.");
  }
  const { added, replaced, skipped, invalid, turnsOffAsking } = await mergeImportedEntries(entries, {
    overwrite: options.overwrite,
    dryRun: options.dryRun,
    allowedOverwrite: options.allowedOverwrite,
    reason: options.reason,
    signal: options.signal,
  });
  return {
    added,
    replaced,
    skipped,
    invalid,
    ...(options.dryRun ? { turnsOffAsking } : {}),
    ...(verifiedSigner ? { verifiedSigner } : {}),
  };
}

export interface VaultStatus {
  path: string;
  secrets: number;
  masterKey: boolean;
  hello: boolean;
  locked: boolean;
  lockMode: LockMode;
  vaultVersion: 1 | 2;
  v1Entries: number;
  v2Entries: number;
  cryptoSuite: string;
  cipher: string;
  kdf: string;
  /** Secrets a command may use without a window asking first. */
  unguarded: number;
  /** Secrets stored before fingerprints existed, so not yet compared for duplicates. */
  unfingerprinted: number;
  /** When each secret was last stored or changed (not merely used), newest first. */
  changes: string[];
}

/** What `hushkey doctor` reports. Reads only; never mints a master key or writes vault.json. */
export function vaultStatus(): VaultStatus {
  const vault = readVault();
  let stored: string | null = null;
  try {
    stored = keyringEntry().getPassword();
  } catch {
    // The credential store is unreachable; reported as missing.
  }
  const lockMode = lockModeOf(stored);
  const now = Date.now();
  const allEntries = Object.values(vault.entries).filter((entry) => !isExpired(entry, now));
  const v2Entries = allEntries.filter((entry) => entry.aad === 3).length;
  const v1Entries = allEntries.length - v2Entries;
  return {
    path: vaultPath(),
    secrets: allEntries.length,
    masterKey: Boolean(stored),
    hello: lockMode === "hello-v1" || lockMode === "hello-v2" || lockMode === "hybrid",
    locked: lockMode !== "none",
    lockMode,
    vaultVersion: vault.version,
    v1Entries,
    v2Entries,
    cryptoSuite: vault.version === 2 && vault.crypto?.suite ? vault.crypto.suite : "legacy-v1",
    cipher: vault.crypto?.cipher ?? "aes-256-gcm",
    kdf: vault.version === 2 && vault.crypto?.kdf ? vault.crypto.kdf : "direct-master-key",
    unguarded: allEntries.filter((entry) => entry.confirm === false).length,
    unfingerprinted: allEntries.filter((entry) => !entry.fp).length,
    changes: allEntries
      .map((entry) => entry.updatedAt)
      .filter((at): at is string => typeof at === "string")
      .sort()
      .reverse(),
  };
}

/** Removes the vault file, backup copy, lock file and master key. Used by tests and `hushkey reset`. */
export async function destroyVault(): Promise<void> {
  if (helloLocked()) await forgetHelloKey(helloName());
  clearLocalKey();
  await withLock(() => {
    removeFile(vaultPath());
    removeFile(prevPath());
    removeFile(relockEpochPath());
    removeFile(runtimeStatePath());
    removeCredential();
  });
  removeFile(lockPath());
}
