import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findNativeWindow } from "./native.js";
import { zeroize } from "./pqc.js";

// Windows Hello lock. The vault master key normally sits in the credential store, where any
// program running as the user can read it. With the lock on, the store holds the key encrypted
// under a key derived from a Windows Hello signature. A Hello key only signs after the user's
// fingerprint, face or PIN, and an RSA signature over the same challenge is always the same
// bytes, so the master key can be recovered with a gesture and not without one.

export type HelloStatus = "ok" | "missing" | "cancelled" | "unavailable" | "failed";
export type HelloAction = "status" | "create" | "create-verify" | "sign" | "delete";
export interface HelloReply {
  status: HelloStatus;
  signature?: string;
  detail?: string;
}
export type HelloHelper = (
  action: HelloAction,
  name: string,
  challenge?: Buffer,
  signal?: AbortSignal,
  reason?: string,
) => Promise<HelloReply>;

const PREFIX_V1 = "hello1.";
const PREFIX_V2 = "hello2.";
const INFO_V1 = Buffer.from("hushkey-hello-v1");
const INFO_V2 = Buffer.from("hushkey-hello-v2");
const HEX_RE = /^[0-9a-fA-F]+$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function helloUiPrefsPath(): string {
  const dir =
    process.env.HUSHKEY_HOME ||
    (process.platform === "win32"
      ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "hushkey")
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support", "hushkey")
        : join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "hushkey"));
  return join(dir, "ui-prefs.json");
}

function parseLangTag(raw: unknown): "zh" | "en" | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /^auto$/i.test(trimmed)) return undefined;
  if (/^zh/i.test(trimmed)) return "zh";
  if (/^en/i.test(trimmed)) return "en";
  return undefined;
}

function readHelloUiPrefsRaw(): Record<string, unknown> | undefined {
  try {
    const raw = JSON.parse(readFileSync(helloUiPrefsPath(), "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

function readHelloThemePref(): "light" | "dark" | undefined {
  const raw = readHelloUiPrefsRaw();
  return raw?.theme === "light" || raw?.theme === "dark" ? raw.theme : undefined;
}

function readHelloLangPref(): "zh" | "en" | undefined {
  const fromEnv = parseLangTag(process.env.HUSHKEY_LANG);
  if (fromEnv) return fromEnv;
  const raw = readHelloUiPrefsRaw();
  return raw?.lang === "zh" || raw?.lang === "en" ? raw.lang : undefined;
}

/** Resolves effective UI language (`"zh"` or `"en"`) from `HUSHKEY_LANG`, `ui-prefs.json`, or OS locale. */
export function resolveHelloLang(): "zh" | "en" {
  const explicit = readHelloLangPref();
  if (explicit) return explicit;
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale ?? "";
    if (/^zh/i.test(locale)) return "zh";
  } catch {
    // Fall through to env locale variables.
  }
  const envLocale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || "";
  return /^zh/i.test(envLocale) ? "zh" : "en";
}

/** Builds CLI arguments for `hushkey-window hello ...`, forwarding `--reason`, `--theme`, and `--lang`. */
export function buildHelloArgs(
  action: HelloAction,
  name: string,
  challenge?: Buffer,
  reason?: string,
  options?: { parentPid?: number | undefined; theme?: string | undefined; lang?: string | undefined },
): string[] {
  const parentPid = options?.parentPid ?? process.pid;
  const args = ["hello", action, name, ...(challenge ? [challenge.toString("hex")] : []), "--parent-pid", String(parentPid)];
  if (action === "create" || action === "create-verify" || action === "sign") {
    if (reason?.trim()) {
      const cleanReason = reason.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 120).trim();
      if (cleanReason) args.push("--reason", cleanReason);
    }
    const theme = options && "theme" in options ? options.theme : readHelloThemePref();
    if (theme === "light" || theme === "dark") {
      args.push("--theme", theme);
    }
    const lang =
      options && "lang" in options
        ? parseLangTag(options.lang)
        : readHelloLangPref() ?? (options === undefined ? resolveHelloLang() : undefined);
    if (lang === "zh" || lang === "en") {
      args.push("--lang", lang);
    }
  }
  return args;
}

const nativeHelper: HelloHelper = (action, name, challenge, signal, reason) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve({ status: "cancelled" });
    const exe = process.platform === "win32" ? findNativeWindow() : undefined;
    if (!exe) return resolve({ status: "unavailable" });
    const args = buildHelloArgs(action, name, challenge, reason);
    // Long enough to find a finger or type a PIN; a prompt nobody answers must not hang a tool call forever.
    execFile(exe, args, { windowsHide: true, timeout: 300_000, ...(signal ? { signal } : {}) }, (error, stdout) => {
      if (
        signal?.aborted ||
        error?.name === "AbortError" ||
        (error as NodeJS.ErrnoException | null)?.code === "ABORT_ERR"
      ) {
        resolve({ status: "cancelled" });
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim()) as HelloReply);
      } catch {
        resolve({ status: "failed", detail: error ? error.message : "no answer from the helper" });
      }
    });
  });

let helper = nativeHelper;
let helperSupportsCreateVerify = true;
/** Replaces the Windows Hello helper; for tests. */
export function setHelloHelper(replacement?: HelloHelper): void {
  helper = replacement ?? nativeHelper;
  helperSupportsCreateVerify =
    replacement === undefined || Function.prototype.toString.call(replacement).includes("create-verify");
}

/** Returns 2 for `hello2.` (HKDF-SHA-512), 1 for legacy `hello1.` (HKDF-SHA-256), or 0 otherwise. */
export function helloVersion(stored: string | null | undefined): 1 | 2 | 0 {
  if (!stored) return 0;
  if (stored.startsWith(PREFIX_V2)) return 2;
  if (stored.startsWith(PREFIX_V1)) return 1;
  return 0;
}

export const isHelloWrapped = (stored: string | null | undefined): stored is string => helloVersion(stored) !== 0;

/** Backward-compatible alias for `isHelloWrapped` (matches both `hello1.` and `hello2.`). */
export const isWrapped = isHelloWrapped;

interface Wrapped {
  challenge: string;
  iv: string;
  tag: string;
  data: string;
}

function keyFrom(signatureHex: string, challenge: Buffer, version: 1 | 2): Buffer {
  if (
    typeof signatureHex !== "string" ||
    signatureHex.length < 32 ||
    signatureHex.length % 2 !== 0 ||
    !HEX_RE.test(signatureHex)
  ) {
    throw new Error("Windows Hello returned an invalid signature.");
  }
  const sigBuf = Buffer.from(signatureHex, "hex");
  try {
    const digest = version === 2 ? "sha512" : "sha256";
    const info = version === 2 ? INFO_V2 : INFO_V1;
    return Buffer.from(hkdfSync(digest, sigBuf, challenge, info, 32));
  } finally {
    zeroize(sigBuf);
  }
}

function describe(reply: HelloReply): string {
  switch (reply.status) {
    case "cancelled":
      return "Windows Hello was cancelled, so the vault stayed locked.";
    case "missing":
      return "The Windows Hello key that locks this vault is gone (Hello was reset on this device). Restore the secrets from a backup with `hushkey import`.";
    case "unavailable":
      return "Windows Hello is not available here: it needs Windows with a PIN, fingerprint or face set up, and the hushkey-window helper built.";
    default:
      return `Windows Hello failed${reply.detail ? `: ${reply.detail}` : "."}`;
  }
}

/** Asks Windows Hello to create or sign a challenge and returns the hex signature. */
export async function signWithHello(
  action: "create" | "sign",
  name: string,
  challenge: Buffer,
  signal?: AbortSignal,
  reason?: string,
): Promise<string> {
  if (signal?.aborted) throw new Error(describe({ status: "cancelled" }));
  const reply = await helper(action, name, challenge, signal, reason);
  if (signal?.aborted) throw new Error(describe({ status: "cancelled" }));
  if (reply.status !== "ok" || !reply.signature) throw new Error(describe(reply));
  return reply.signature;
}

const NON_REPEATABLE_MSG =
  "This device's Windows Hello key does not give repeatable signatures, so it cannot lock the vault. Nothing was changed.";

/**
 * Creates a Windows Hello key and signs the same challenge a second time to verify repeatability.
 * Uses unified `create-verify` when supported by the helper, falling back to `create` + `sign`.
 * Deletes the key and throws if the two signatures differ.
 */
export async function createAndVerifyHello(name: string, challenge: Buffer, reason?: string, signal?: AbortSignal): Promise<string> {
  if (helperSupportsCreateVerify) {
    if (signal?.aborted) throw new Error(describe({ status: "cancelled" }));
    const unified = await helper("create-verify", name, challenge, signal, reason);
    if (signal?.aborted) throw new Error(describe({ status: "cancelled" }));
    if (unified.status === "ok" && unified.signature) {
      return unified.signature;
    }
    const fallbackToTwoStep =
      unified.status === "failed" && /unknown action|unsupported|usage:/i.test(unified.detail ?? "");
    if (!fallbackToTwoStep) {
      if (unified.status === "failed" && /repeat/i.test(unified.detail ?? "")) {
        await helper("delete", name).catch(() => {});
        throw new Error(NON_REPEATABLE_MSG);
      }
      throw new Error(describe(unified));
    }
  }
  const first = await signWithHello("create", name, challenge, signal, reason);
  let second: string;
  try {
    second = await signWithHello("sign", name, challenge, signal, reason);
  } catch (error) {
    await helper("delete", name).catch(() => {});
    throw error;
  }
  if (first !== second) {
    await helper("delete", name).catch(() => {});
    throw new Error(NON_REPEATABLE_MSG);
  }
  return first;
}

export async function helloAvailable(name: string): Promise<boolean> {
  const { status } = await helper("status", name);
  return status === "ok" || status === "missing";
}

/**
 * Creates the Hello key and returns the master key encrypted under it (`hello2.`, HKDF-SHA-512).
 * Signs twice on purpose: the value only goes into the credential store once a second, separate
 * gesture has reproduced the signature, which is what every later unlock depends on.
 */
export async function wrapWithHello(name: string, masterKey: Buffer, reason?: string, signal?: AbortSignal): Promise<string> {
  const challenge = randomBytes(32);
  const sig = await createAndVerifyHello(name, challenge, reason, signal);
  const key = keyFrom(sig, challenge, 2);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(INFO_V2);
    const data = Buffer.concat([cipher.update(masterKey), cipher.final()]);
    const wrapped: Wrapped = {
      challenge: challenge.toString("base64"),
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
    return PREFIX_V2 + Buffer.from(JSON.stringify(wrapped)).toString("base64url");
  } finally {
    zeroize(key);
  }
}

function decodeStrictBase64(value: string): Buffer | undefined {
  if (value.length === 0 || value.length % 4 !== 0 || !BASE64_RE.test(value)) return undefined;
  return Buffer.from(value, "base64");
}

/** Asks for a Hello gesture and returns the master key (supports both `hello2.` and legacy `hello1.`). */
export async function unwrapWithHello(name: string, stored: string, signal?: AbortSignal, reason?: string): Promise<Buffer> {
  const version = helloVersion(stored);
  if (version === 0) {
    throw new Error("The locked master key in the credential store is damaged.");
  }
  const prefix = version === 2 ? PREFIX_V2 : PREFIX_V1;
  const info = version === 2 ? INFO_V2 : INFO_V1;
  let wrapped: Wrapped;
  try {
    const parsed = JSON.parse(Buffer.from(stored.slice(prefix.length), "base64url").toString("utf8")) as Partial<Wrapped>;
    if (
      typeof parsed?.challenge !== "string" ||
      typeof parsed?.iv !== "string" ||
      typeof parsed?.tag !== "string" ||
      typeof parsed?.data !== "string"
    ) {
      throw new Error("missing fields");
    }
    wrapped = parsed as Wrapped;
  } catch {
    throw new Error("The locked master key in the credential store is damaged.");
  }
  const challenge = decodeStrictBase64(wrapped.challenge);
  const iv = decodeStrictBase64(wrapped.iv);
  const tag = decodeStrictBase64(wrapped.tag);
  const data = decodeStrictBase64(wrapped.data);
  if (
    !challenge ||
    !iv ||
    !tag ||
    !data ||
    challenge.length < 16 ||
    challenge.length > 128 ||
    iv.length !== 12 ||
    tag.length !== 16 ||
    data.length === 0
  ) {
    throw new Error("The locked master key in the credential store is damaged.");
  }
  const sig = await signWithHello("sign", name, challenge, signal, reason);
  const key = keyFrom(sig, challenge, version);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAAD(info);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    throw new Error("Windows Hello answered, but with a different key than the one that locked this vault.");
  } finally {
    zeroize(key);
  }
}

export async function forgetHelloKey(name: string): Promise<void> {
  await helper("delete", name);
}
