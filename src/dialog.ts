import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { copyToClipboard } from "./clipboard.js";
import { ensurePrivateDir, writeFilePrivate } from "./fsx.js";
import { findNativeWindow } from "./native.js";
import { dataDir, EXPIRY_CHOICES, isSideVault, isUnlockedCached, pidAlive, vaultLockMode, type Expiry, type SecretMeta } from "./vault.js";

const PROMPT_MAX_BODY_BYTES = 128 * 1024;
const MANAGE_MAX_BODY_BYTES = 2 * 1024 * 1024;
const INITIAL_LOAD_TIMEOUT_MS = 30_000;
const ASSETS = fileURLToPath(new URL("../../assets/", import.meta.url));

export type UiTheme = "auto" | "light" | "dark";
export type UiDensity = "comfortable" | "compact";

export interface UiPrefs {
  theme?: UiTheme | undefined;
  lang?: "zh" | "en" | undefined;
  density?: UiDensity | undefined;
  pinned?: string[] | undefined;
}

function sanitizePinned(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, 128);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 200) break;
  }
  return out;
}

function uiPrefsPath(): string {
  return join(dataDir(), "ui-prefs.json");
}

function uiStatePath(): string {
  return join(dataDir(), "ui-state.json");
}

/** Reads persisted UI theme/language/density/pinned preference safely (returns empty object on missing/corrupt file). */
export function readUiPrefs(): UiPrefs {
  try {
    const raw = JSON.parse(readFileSync(uiPrefsPath(), "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const theme = raw.theme === "light" || raw.theme === "dark" || raw.theme === "auto" ? raw.theme : undefined;
    const lang = raw.lang === "zh" || raw.lang === "en" ? raw.lang : undefined;
    const density = raw.density === "comfortable" || raw.density === "compact" ? raw.density : undefined;
    const pinned = sanitizePinned(raw.pinned);
    return {
      ...(theme ? { theme } : {}),
      ...(lang ? { lang } : {}),
      ...(density ? { density } : {}),
      ...(pinned ? { pinned } : {}),
    };
  } catch {
    return {};
  }
}

/** Persists UI theme/language/density/pinned preference atomically inside dataDir(). */
export function writeUiPrefs(patch: UiPrefs): UiPrefs {
  const pinnedPatch = patch.pinned !== undefined ? sanitizePinned(patch.pinned) : undefined;
  const next: UiPrefs = {
    ...readUiPrefs(),
    ...(patch.theme !== undefined ? { theme: patch.theme } : {}),
    ...(patch.lang !== undefined ? { lang: patch.lang } : {}),
    ...(patch.density !== undefined ? { density: patch.density } : {}),
    ...(pinnedPatch !== undefined ? { pinned: pinnedPatch } : {}),
  };
  try {
    ensurePrivateDir(dataDir());
    writeFilePrivate(uiPrefsPath(), `${JSON.stringify(next, null, 2)}\n`);
  } catch {
    // Non-fatal UI preference persistence failure.
  }
  return next;
}

/** True only when the user explicitly selected English via HUSHKEY_LANG or ui-prefs.json. */
export function preferEnglishUi(): boolean {
  const envLang = process.env.HUSHKEY_LANG?.trim();
  if (envLang) return /^en/i.test(envLang);
  const prefLang = readUiPrefs().lang;
  if (prefLang) return prefLang === "en";
  return false;
}

function resolveLockPromptData(request: { needsUnlock?: boolean | undefined; lockMode?: string | undefined }): {
  needsUnlock: boolean;
  lockMode: string;
} {
  if (request.needsUnlock !== undefined && request.lockMode !== undefined) {
    return { needsUnlock: request.needsUnlock, lockMode: request.lockMode };
  }
  try {
    const mode = vaultLockMode();
    return {
      needsUnlock: request.needsUnlock ?? (mode !== "none" && !isUnlockedCached()),
      lockMode: request.lockMode ?? mode,
    };
  } catch {
    return {
      needsUnlock: request.needsUnlock ?? false,
      lockMode: request.lockMode ?? "none",
    };
  }
}

function readSavedBrowserSize(): { width: number; height: number } | undefined {
  try {
    const raw = JSON.parse(readFileSync(uiStatePath(), "utf8")) as Record<string, unknown>;
    const width = typeof raw.width === "number" && Number.isFinite(raw.width) ? Math.round(raw.width) : 0;
    const height = typeof raw.height === "number" && Number.isFinite(raw.height) ? Math.round(raw.height) : 0;
    if (width >= 520 && width <= 3840 && height >= 380 && height <= 2160) return { width, height };
  } catch {}
  return undefined;
}

export type Page = "secret" | "secrets" | "approve" | "passphrase" | "manage";

/** Thrown by an action handler to send a message back to the page while keeping the window open. */
export class PageError extends Error {}

export interface WindowHandle {
  onExit?: (cb: () => void) => void;
  /** Closes the window from this side, for when the caller stops waiting. */
  close?: () => void;
}

export type WindowOpener = (url: string) => WindowHandle | void;

export interface WindowSession<T> {
  page: Page;
  data: Record<string, unknown>;
  /** null keeps the window open until the user closes it. */
  timeoutSeconds: number | null;
  /** Result when the user closes the window or declines. */
  closed: T;
  timedOut: T;
  /** Ends the session and closes the window when the caller gives up, resolving with `cancelled`. */
  signal?: AbortSignal | undefined;
  cancelled?: T;
  /** Optional cleanup hook called once when the session finishes, closes, or errors. */
  onClose?: (() => void) | undefined;
  /** Optional request body byte limit override. */
  maxBodyBytes?: number | undefined;
  /** Page actions. A return value is sent back as JSON; call `finish` to end the session. */
  actions: Record<string, (body: Record<string, unknown>, finish: (result: T) => void) => unknown>;
}

function findBrowser(): string | undefined {
  // Only a side vault (tests, development) may swap the window program; for the real vault that would let any caller answer its own prompts.
  if (process.env.HUSHKEY_BROWSER && isSideVault()) return process.env.HUSHKEY_BROWSER;
  const candidates: string[] = [];
  if (process.platform === "win32") {
    for (const root of [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
      if (!root) continue;
      candidates.push(join(root, "Microsoft", "Edge", "Application", "msedge.exe"), join(root, "Google", "Chrome", "Application", "chrome.exe"));
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge");
  }
  return candidates.find((path) => existsSync(path));
}

/** Which kind of window prompts will open in, for `hushkey doctor`. */
export function windowBackend(): { kind: "native" | "browser" | "default"; path?: string } {
  const native = findNativeWindow();
  if (native) return { kind: "native", path: native };
  const browser = findBrowser();
  return browser ? { kind: "browser", path: browser } : { kind: "default" };
}

/** Claims a stagger slot across processes so concurrent prompts do not stack at identical coordinates. */
function claimCascadeSlot(): { offset: number; release: () => void } {
  try {
    ensurePrivateDir(dataDir());
    const owner = `${process.pid}:${randomBytes(6).toString("hex")}`;
    let retries = 0;
    for (let slot = 0; slot < 6 && retries < 12; slot++) {
      const path = join(dataDir(), `window-slot-${slot}.lock`);
      try {
        const fd = openSync(path, "wx");
        try {
          writeSync(fd, owner);
        } finally {
          closeSync(fd);
        }
        return {
          offset: slot * 28,
          release: () => {
            try {
              if (readFileSync(path, "utf8") === owner) rmSync(path, { force: true });
            } catch {}
          },
        };
      } catch {
        try {
          const age = Date.now() - statSync(path).mtimeMs;
          const holderPid = Number(readFileSync(path, "utf8").split(":")[0]);
          if ((age > 500 && holderPid > 0 && !pidAlive(holderPid)) || age > 20 * 60_000) {
            rmSync(path, { force: true });
            retries++;
            slot--;
          }
        } catch {}
      }
    }
  } catch {}
  return { offset: 0, release: () => {} };
}

function openBrowserWindow(url: string, page: Page): void {
  // Browsers only take the URL as an argument. It opens the page once; the page then holds the session key.
  const browser = findBrowser();
  if (browser) {
    const saved = page === "manage" ? readSavedBrowserSize() : undefined;
    const windowSize = page === "manage" ? `--window-size=${saved?.width ?? 940},${saved?.height ?? 680}` : "--window-size=460,440";
    // A dedicated profile keeps extensions, sync and the password manager away from the input.
    spawn(
      browser,
      [
        `--app=${url}`,
        `--user-data-dir=${join(dataDir(), "prompt-profile")}`,
        windowSize,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-sync",
        "--disable-background-mode",
        "--disable-features=Translate,AutofillServerCommunication,PasswordManagerOnboarding,msEdgeSidebarV2,EdgeCollections",
      ],
      { detached: true, stdio: "ignore" },
    ).unref();
    return;
  }
  const opener = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(opener[0] as string, opener[1] as string[], { detached: true, stdio: "ignore" }).unref();
}

interface NativeLaunch {
  handle: WindowHandle;
  onEarlyFailure: (cb: (detail: string) => void) => void;
  cleanup: () => void;
}

function openNativeWindow(url: string, page: Page, offset: number, wasServed: () => boolean): NativeLaunch | undefined {
  const native = findNativeWindow();
  if (!native) return undefined;
  // The URL goes through stdin so it never shows up in a process listing.
  const args = ["--data-dir", join(dataDir(), "webview"), "--parent-pid", String(process.pid)];
  const prefs = readUiPrefs();
  if (prefs.theme === "light" || prefs.theme === "dark") {
    args.push("--theme", prefs.theme);
  }
  if (page === "manage") {
    args.push("--title", "Hushkey", "--no-topmost", "--resizable", "--state-file", uiStatePath());
  } else if (offset > 0) {
    args.push("--offset", String(offset));
  }
  const child = spawn(native, args, { detached: true, stdio: ["pipe", "ignore", "pipe"] });
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBytes < 4096) {
      const take = chunk.subarray(0, 4096 - stderrBytes);
      stderrChunks.push(take);
      stderrBytes += take.length;
    }
  });
  child.stderr?.on("error", () => {});
  child.stdin!.on("error", () => {});
  child.stdin!.end(`${url}\n`);
  child.unref();

  let exitCb: (() => void) | undefined;
  let crashCb: ((detail: string) => void) | undefined;
  let closingFromHost = false;
  let done = false;
  const finishChild = (code: number | null, sig: NodeJS.Signals | null, err?: Error) => {
    if (done) return;
    done = true;
    const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
    // Only fall back to browser on genuine launch/runtime errors (non-zero exit, signal, spawn error).
    // A clean code 0 exit before load means the user closed the window intentionally.
    if (!closingFromHost && !wasServed() && (err || code !== 0 || sig !== null)) {
      const detail = err ? err.message : stderrText || `exit ${code ?? sig ?? "unknown"}`;
      if (crashCb) {
        crashCb(detail);
        return;
      }
    }
    exitCb?.();
  };
  child.once("exit", (code, sig) => finishChild(code, sig));
  child.once("error", (err) => finishChild(null, null, err));

  return {
    handle: {
      onExit(cb) {
        exitCb = cb;
      },
      close: () => {
        closingFromHost = true;
        child.stderr?.destroy();
        try {
          child.kill();
        } catch {}
      },
    },
    onEarlyFailure(cb) {
      crashCb = cb;
    },
    cleanup: () => {
      child.stderr?.destroy();
    },
  };
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function same(given: string | undefined, expected: string): boolean {
  const a = Buffer.from(given ?? "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function systemLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale ?? "";
  } catch {
    return "";
  }
}

const FALLBACK_ICON_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230F1219'/%3E%3Crect x='.75' y='.75' width='30.5' height='30.5' rx='7.25' fill='none' stroke='%2360A5FA' stroke-opacity='.28' stroke-width='1.2'/%3E%3Cg fill='none' stroke='%23F1F5F9' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='19' r='4.6'/%3E%3Cpath d='M15.4 15.6 23.5 7.5m-2.2 2.2 2.4 2.4M18.8 12.2l2 2'/%3E%3C/g%3E%3Ccircle cx='12' cy='19' r='1.75' fill='%233B82F6'/%3E%3C/svg%3E";

const pageFiles = [
  "secret.html",
  "secrets.html",
  "approve.html",
  "passphrase.html",
  "manage.html",
  "manage.css",
  "manage-i18n.js",
  "manage-app.js",
  "shared.css",
  "shared.js",
] as const;
let pinnedAssets: Map<string, string> | undefined;
let cachedIconUri: string | undefined;

/** Reads `assets/icon-64.png` as a cached PNG data-URI, falling back to an obsidian-sapphire inline SVG. */
export function iconDataUri(live = false): string {
  if (!live && cachedIconUri !== undefined) return cachedIconUri;
  const iconPath = join(ASSETS, "icon-64.png");
  let uri = FALLBACK_ICON_URI;
  try {
    if (existsSync(iconPath)) {
      const buf = readFileSync(iconPath);
      if (buf.length > 0) {
        uri = `data:image/png;base64,${buf.toString("base64")}`;
      }
    }
  } catch {
    uri = FALLBACK_ICON_URI;
  }
  if (!live) cachedIconUri = uri;
  return uri;
}

/**
 * Reads the window pages once and keeps them for the life of this process. A long-running server
 * then shows the pages it was started with: an upgrade cannot pair new pages with old handlers, and
 * a file changed on disk later does not reach windows this process opens. `HUSHKEY_DEV_ASSETS=1`
 * (side vaults only) reads from disk every time, for working on the pages.
 */
export function pinAssets(): Map<string, string> {
  if (!pinnedAssets) {
    const map = new Map<string, string>();
    for (const file of pageFiles) {
      const fullPath = join(ASSETS, file);
      if (!existsSync(fullPath)) {
        throw new Error(`Missing required hushkey UI asset: ${fullPath}`);
      }
      map.set(file, readFileSync(fullPath, "utf8"));
    }
    iconDataUri(false);
    pinnedAssets = map;
  }
  return pinnedAssets;
}

function renderPage(page: Page, data: Record<string, unknown>): string {
  const live = Boolean(process.env.HUSHKEY_DEV_ASSETS) && isSideVault();
  const read = (file: string) => {
    if (live) return readFileSync(join(ASSETS, file), "utf8");
    const content = pinAssets().get(file);
    if (content === undefined) throw new Error(`Pinned hushkey UI asset unavailable: ${file}`);
    return content;
  };
  const prefs = readUiPrefs();
  const json = JSON.stringify({
    ...data,
    lang: process.env.HUSHKEY_LANG ?? "",
    prefLang: prefs.lang ?? "",
    theme: prefs.theme ?? "auto",
    ...(page === "manage" && prefs.density ? { density: prefs.density } : {}),
    ...(page === "manage" && prefs.pinned ? { pinned: prefs.pinned } : {}),
    sysLang: systemLocale(),
    quiet: /^off$/i.test(process.env.HUSHKEY_SOUND ?? ""),
  }).replace(/</g, "\\u003c");
  const icon = iconDataUri(live);
  let rendered = read(`${page}.html`)
    .replace("/*__HUSHKEY_CSS__*/", () => read("shared.css"))
    .replace("/*__HUSHKEY_SHARED__*/", () => read("shared.js"))
    .replace("/*__HUSHKEY_REQUEST__*/null", () => json)
    .replaceAll("/*__HUSHKEY_ICON__*/", () => icon);
  if (page === "manage") {
    rendered = rendered
      .replace("/*__HUSHKEY_MANAGE_CSS__*/", () => read("manage.css"))
      .replace("/*__HUSHKEY_MANAGE_I18N__*/", () => read("manage-i18n.js"))
      .replace("/*__HUSHKEY_MANAGE_APP__*/", () => read("manage-app.js"));
  }
  return rendered;
}

/**
 * Serves one page on a one-shot loopback server and opens it in a window.
 *
 * The URL token opens the page once. The page carries a separate session key that every POST
 * must send in a header, so someone who reads the URL later (from a process listing, say) can
 * neither load the page nor act on it.
 */
export function openSession<T>(session: WindowSession<T>, open?: WindowOpener): Promise<T> {
  const { signal } = session;
  const cancelled = "cancelled" in session ? (session.cancelled as T) : session.closed;
  if (signal?.aborted) {
    session.onClose?.();
    return Promise.resolve(cancelled);
  }
  // A side vault can answer its own yes/no confirmations, so tests run without a window on screen.
  // The real vault never takes this path, and windows that collect a value are not answered at all.
  const auto = !open && isSideVault() ? process.env.HUSHKEY_AUTO_ANSWER : undefined;
  if (auto === "decline") {
    session.onClose?.();
    return Promise.resolve(session.closed);
  }
  if (auto === "approve" && session.actions.approve) {
    return new Promise<T>((resolve, reject) => {
      Promise.resolve(
        session.actions.approve!({}, (result) => {
          session.onClose?.();
          resolve(result);
        }),
      ).catch((error) => {
        session.onClose?.();
        reject(error);
      });
    });
  }
  const token = randomBytes(32).toString("base64url");
  const sessionKey = randomBytes(32).toString("base64url");
  const html = renderPage(session.page, { ...session.data, session: sessionKey });
  const slot = open || session.page === "manage" ? { offset: 0, release: () => {} } : claimCascadeSlot();
  const maxBodyBytes = session.maxBodyBytes ?? (session.page === "manage" ? MANAGE_MAX_BODY_BYTES : PROMPT_MAX_BODY_BYTES);

  return new Promise((resolve, reject) => {
    let settled = false;
    let served = false;
    let lastSeen = 0;
    let inFlightActions = 0;
    let origin = "";
    let usingNativeWindow = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let loadDeadline: ReturnType<typeof setTimeout> | undefined;
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setInterval> | undefined;
    let opened: WindowHandle | void;
    let cleanupNative: (() => void) | undefined;

    const clearTimers = () => {
      if (deadline) clearTimeout(deadline);
      if (loadDeadline) clearTimeout(loadDeadline);
      if (exitTimer) clearTimeout(exitTimer);
      if (watchdog) clearInterval(watchdog);
      deadline = undefined;
      loadDeadline = undefined;
      exitTimer = undefined;
      watchdog = undefined;
    };

    const finish = (result: T) => {
      if (settled) return;
      settled = true;
      clearTimers();
      signal?.removeEventListener("abort", onAbort);
      cleanupNative?.();
      slot.release();
      try {
        session.onClose?.();
      } catch {}
      server.close();
      // Give loopback responses a brief window to flush cleanly to WebView2 before force-closing keep-alive sockets.
      const closeTimer = setTimeout(() => {
        try {
          server.closeAllConnections();
        } catch {}
      }, 80);
      closeTimer.unref();
      resolve(result);
    };

    // Mark settled and disable fallback before closing the native child so abort never spawns a browser.
    const onAbort = () => {
      const handle = opened;
      finish(cancelled);
      handle?.close?.();
    };

    const security = {
      "Cache-Control": "no-store",
      // no-referrer would make the browser send `Origin: null` on our own POSTs.
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    };

    const startActiveDeadline = () => {
      if (loadDeadline) {
        clearTimeout(loadDeadline);
        loadDeadline = undefined;
      }
      if (session.timeoutSeconds !== null && !deadline) {
        deadline = setTimeout(() => finish(session.timedOut), session.timeoutSeconds * 1000);
        deadline.unref();
      }
    };

    const handle = async (req: IncomingMessage, res: ServerResponse) => {
      const pathOnly = (req.url ?? "").split("?")[0] ?? "";
      const parts = pathOnly.split("/");
      const [, given = "", action = ""] = parts;
      // Reject extra trailing segments and DNS-rebound Host headers.
      if (parts.length > 3 || req.headers.host !== new URL(origin).host || !same(given, token)) {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "GET" && action === "") {
        if (served) {
          // Two loads mean something other than the window opened the URL, and it may hold the
          // session key. Whichever of the two is the real window, end the session as declined.
          res.writeHead(410).end();
          finish(session.closed);
          return;
        }
        served = true;
        lastSeen = Date.now();
        startActiveDeadline();
        res.writeHead(200, { ...security, "Content-Type": "text/html; charset=utf-8" }).end(html);
        return;
      }
      // Only our page has the session key; a custom header also rules out plain cross-site forms.
      if (req.method !== "POST" || req.headers.origin !== origin || !same(req.headers["x-hushkey-session"] as string | undefined, sessionKey)) {
        res.writeHead(403).end();
        return;
      }
      lastSeen = Date.now();
      if (action === "alive") {
        res.writeHead(204, security).end();
        return;
      }
      if (action === "decline") {
        let ended = false;
        const done = () => {
          if (ended) return;
          ended = true;
          finish(session.closed);
        };
        res.once("finish", done);
        res.once("close", done);
        res.writeHead(204, security).end();
        return;
      }
      const handler = session.actions[action];
      if (!handler) {
        res.writeHead(404).end();
        return;
      }
      let body: Record<string, unknown>;
      try {
        const text = await readBody(req, maxBodyBytes);
        if (!text) {
          body = {};
        } else {
          const parsed = JSON.parse(text) as unknown;
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            if (!res.headersSent) res.writeHead(400, security).end();
            return;
          }
          body = parsed as Record<string, unknown>;
        }
      } catch {
        if (!res.headersSent) res.writeHead(400, security).end();
        return;
      }
      if (settled) return;
      // A handler that ends the session must still get its reply out, so bind finish/close before sending.
      let ending: { result: T } | undefined;
      inFlightActions++;
      try {
        const result = await handler(body, (value) => void (ending = { result: value }));
        if (settled) return;
        if (ending) {
          let ended = false;
          const complete = () => {
            if (ended) return;
            ended = true;
            finish(ending!.result);
          };
          res.once("finish", complete);
          res.once("close", complete);
        }
        if (result === undefined) res.writeHead(204, security).end();
        else res.writeHead(200, { ...security, "Content-Type": "application/json" }).end(JSON.stringify(result));
      } catch (error) {
        if (settled) return;
        const message = error instanceof PageError ? error.message : "failed";
        if (!res.headersSent) {
          res.writeHead(400, { ...security, "Content-Type": "application/json" }).end(JSON.stringify({ error: message }));
        } else {
          res.end();
        }
      } finally {
        inFlightActions = Math.max(0, inFlightActions - 1);
        lastSeen = Date.now();
      }
    };

    const server = createServer((req, res) => {
      handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
        else res.end();
      });
    });

    server.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      signal?.removeEventListener("abort", onAbort);
      cleanupNative?.();
      slot.release();
      try {
        session.onClose?.();
      } catch {}
      reject(err);
    });

    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      origin = `http://127.0.0.1:${port}`;
      const url = `${origin}/${token}`;
      // Fail closed if the browser/window never loads the page (e.g., closed during startup or spawn failed).
      const loadTimeoutMs = session.timeoutSeconds !== null ? Math.min(INITIAL_LOAD_TIMEOUT_MS, session.timeoutSeconds * 1000) : INITIAL_LOAD_TIMEOUT_MS;
      loadDeadline = setTimeout(() => {
        if (!served) finish(session.timeoutSeconds === null ? session.closed : session.timedOut);
      }, loadTimeoutMs);
      loadDeadline.unref();

      // Short prompts keep an 8s heartbeat watchdog for browser tabs killed without firing pagehide.
      // Pause the watchdog while an action (such as Windows Hello unlock) is actively in flight.
      // For the long-lived Control Center (`timeoutSeconds === null`):
      // - Native windows report exit directly via `onExit`, so sleep/lock screen throttling never kills the UI.
      // - Browser fallback gets a generous 60s grace window.
      watchdog = setInterval(() => {
        if (!lastSeen || inFlightActions > 0) return;
        if (session.timeoutSeconds === null && usingNativeWindow) return;
        const graceMs = session.timeoutSeconds === null ? 60_000 : 8_000;
        if (Date.now() - lastSeen > graceMs) finish(session.closed);
      }, 1000);
      watchdog.unref();

      try {
        if (open) {
          opened = open(url);
        } else {
          const launched = openNativeWindow(url, session.page, slot.offset, () => served);
          if (launched) {
            usingNativeWindow = true;
            opened = launched.handle;
            cleanupNative = launched.cleanup;
            launched.onEarlyFailure((detail) => {
              if (settled || served) return;
              process.stderr.write(`hushkey: native window failed before load (${detail}); falling back to browser.\n`);
              usingNativeWindow = false;
              opened = undefined;
              cleanupNative?.();
              cleanupNative = undefined;
              try {
                openBrowserWindow(url, session.page);
              } catch {
                finish(session.closed);
              }
            });
          } else {
            openBrowserWindow(url, session.page);
          }
        }
        opened?.onExit?.(() => {
          if (settled) return;
          // Brief grace window so an in-flight localhost POST finishes before the session closes.
          exitTimer = setTimeout(() => finish(session.closed), 60);
          exitTimer.unref();
        });
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      } catch (error) {
        if (!settled) {
          settled = true;
          clearTimers();
          signal?.removeEventListener("abort", onAbort);
          cleanupNative?.();
          slot.release();
          try {
            session.onClose?.();
          } catch {}
          server.close();
          reject(error);
        }
      }
    });
  });
}

// ---- The four short prompt windows -----------------------------------------------------

export interface SecretSubmission {
  value: string;
  expires: Expiry;
  confirm: boolean;
}

export interface SecretRequest {
  name: string;
  purpose: string;
  group?: string | undefined;
  hint?: string | undefined;
  client?: string | undefined;
  expires: Expiry;
  replacing: boolean;
  timeoutSeconds?: number | undefined;
  signal?: AbortSignal | undefined;
  needsUnlock?: boolean | undefined;
  lockMode?: string | undefined;
  /** Optional save callback run before closing the dialog so unlock cancellation keeps user input intact. */
  onSubmit?: ((submission: SecretSubmission, signal: AbortSignal) => Promise<unknown>) | undefined;
}

export type SecretResult =
  | { status: "submitted"; value: string; expires: Expiry; confirm: boolean }
  | { status: "declined" }
  | { status: "timeout" }
  | { status: "cancelled" };

/** Asks the user to type a secret. */
export function promptForSecret({ signal, onSubmit, ...request }: SecretRequest, open?: WindowOpener): Promise<SecretResult> {
  const timeoutSeconds = request.timeoutSeconds ?? 300;
  const lockData = resolveLockPromptData(request);
  const submitController = new AbortController();
  const submitSignal = signal ? AbortSignal.any([signal, submitController.signal]) : submitController.signal;
  let submitting = false;
  return openSession<SecretResult>(
    {
      page: "secret",
      data: {
        ...request,
        ...lockData,
        hasOnSubmit: Boolean(onSubmit),
        hint: request.hint ?? "",
        group: request.group ?? "",
        client: request.client ?? "",
        choices: EXPIRY_CHOICES,
        timeoutSeconds,
      },
      timeoutSeconds,
      closed: { status: "declined" },
      timedOut: { status: "timeout" },
      cancelled: { status: "cancelled" },
      signal,
      onClose: () => submitController.abort(),
      actions: {
        submit: async (body, finish) => {
          const value = typeof body.value === "string" ? body.value.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "") : "";
          const expires = EXPIRY_CHOICES.find((choice) => choice === body.expires);
          if (!value.trim() || !expires) throw new PageError("invalid");
          if (Buffer.byteLength(value) > 64 * 1024) throw new PageError("Value exceeds the 64 KB size limit.");
          const confirm = body.confirm !== false;
          if (onSubmit) {
            if (submitting) throw new PageError("busy");
            submitting = true;
            try {
              const result = await onSubmit({ value, expires, confirm }, submitSignal);
              finish({ status: "submitted", value, expires, confirm });
              return { ok: true, ...(result !== undefined ? { result } : {}) };
            } catch (error) {
              if (error instanceof PageError) throw error;
              throw new PageError(error instanceof Error && error.message ? error.message : "failed");
            } finally {
              submitting = false;
            }
          }
          finish({ status: "submitted", value, expires, confirm });
        },
      },
    },
    open,
  );
}

export interface SecretsSubmission {
  values: Record<string, string>;
  expires: Expiry;
  confirm: boolean;
}

export interface SecretsRequest {
  /** One sentence covering the whole set, shown as the window's heading. */
  purpose: string;
  group?: string | undefined;
  items: { name: string; purpose?: string | undefined; hint?: string | undefined; replacing: boolean }[];
  client?: string | undefined;
  expires: Expiry;
  timeoutSeconds?: number | undefined;
  signal?: AbortSignal | undefined;
  needsUnlock?: boolean | undefined;
  lockMode?: string | undefined;
  /** Optional save callback run before closing the dialog so unlock cancellation keeps all entered values intact. */
  onSubmit?: ((submission: SecretsSubmission, signal: AbortSignal) => Promise<unknown>) | undefined;
}

export type SecretsResult =
  | { status: "submitted"; values: Record<string, string>; expires: Expiry; confirm: boolean }
  | { status: "declined" }
  | { status: "timeout" }
  | { status: "cancelled" };

/** Asks for several secrets in one window (a key pair, a set of keys). Boxes left empty are simply not returned. */
export function promptForSecrets({ signal, onSubmit, ...request }: SecretsRequest, open?: WindowOpener): Promise<SecretsResult> {
  const timeoutSeconds = request.timeoutSeconds ?? 300;
  const wanted = new Set(request.items.map((item) => item.name));
  const lockData = resolveLockPromptData(request);
  const submitController = new AbortController();
  const submitSignal = signal ? AbortSignal.any([signal, submitController.signal]) : submitController.signal;
  let submitting = false;
  return openSession<SecretsResult>(
    {
      page: "secrets",
      data: {
        ...request,
        ...lockData,
        hasOnSubmit: Boolean(onSubmit),
        group: request.group ?? "",
        client: request.client ?? "",
        choices: EXPIRY_CHOICES,
        timeoutSeconds,
      },
      timeoutSeconds,
      closed: { status: "declined" },
      timedOut: { status: "timeout" },
      cancelled: { status: "cancelled" },
      signal,
      onClose: () => submitController.abort(),
      actions: {
        submit: async (body, finish) => {
          const expires = EXPIRY_CHOICES.find((choice) => choice === body.expires);
          const given = body.values && typeof body.values === "object" && !Array.isArray(body.values) ? (body.values as Record<string, unknown>) : {};
          const values: Record<string, string> = {};
          for (const [name, raw] of Object.entries(given)) {
            if (!wanted.has(name) || typeof raw !== "string") throw new PageError("invalid");
            const value = raw.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");
            if (!value.trim()) continue;
            if (Buffer.byteLength(value) > 64 * 1024) throw new PageError(`${name} exceeds the 64 KB size limit.`);
            values[name] = value;
          }
          if (Object.keys(values).length === 0 || !expires) throw new PageError("invalid");
          const confirm = body.confirm !== false;
          if (onSubmit) {
            if (submitting) throw new PageError("busy");
            submitting = true;
            try {
              const result = await onSubmit({ values, expires, confirm }, submitSignal);
              finish({ status: "submitted", values, expires, confirm });
              return { ok: true, ...(result !== undefined ? { result } : {}) };
            } catch (error) {
              if (error instanceof PageError) throw error;
              throw new PageError(error instanceof Error && error.message ? error.message : "failed");
            } finally {
              submitting = false;
            }
          }
          finish({ status: "submitted", values, expires, confirm });
        },
      },
    },
    open,
  );
}

export type RememberChoice = "once" | "15m" | "1h" | "always";

export interface ApprovalRequest {
  client?: string | undefined;
  command: string;
  argv?: string[] | undefined;
  /** Text piped to the command's standard input. Shown in full: `python -` with a script on stdin runs that script. */
  stdin?: string | undefined;
  env?: Record<string, string> | undefined;
  cwd?: string | undefined;
  shell?: string | undefined;
  /** Whether 15m/1h temporary grants may be chosen (false for unidentified HTTP callers). */
  allowTemporaryGrants?: boolean | undefined;
  /** `envVars` receive the value; `fileVars` receive the path of a temporary file holding it. */
  secrets: { name: string; envVars?: string[] | undefined; fileVars?: string[] | undefined; purpose?: string | undefined }[];
  timeoutSeconds?: number | undefined;
  signal?: AbortSignal | undefined;
  needsUnlock?: boolean | undefined;
  lockMode?: string | undefined;
}

export type ApprovalResult =
  | { status: "approved"; always: boolean; remember?: "15m" | "1h" }
  | { status: "declined" }
  | { status: "timeout" }
  | { status: "cancelled" };

/** Shows the command that wants to use secrets and waits for the user to allow or refuse it. */
export function promptForApproval({ signal, ...request }: ApprovalRequest, open?: WindowOpener): Promise<ApprovalResult> {
  const timeoutSeconds = request.timeoutSeconds ?? 180;
  const allowTemporaryGrants = request.allowTemporaryGrants !== false;
  const lockData = resolveLockPromptData(request);
  return openSession<ApprovalResult>(
    {
      page: "approve",
      data: {
        ...request,
        ...lockData,
        mode: "run",
        client: request.client ?? "",
        cwd: request.cwd ?? "",
        shell: request.shell ?? "",
        allowTemporaryGrants,
        ...(request.argv ? { argv: request.argv } : {}),
        ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
        ...(request.env ? { env: request.env } : {}),
        timeoutSeconds,
      },
      timeoutSeconds,
      closed: { status: "declined" },
      timedOut: { status: "timeout" },
      cancelled: { status: "cancelled" },
      signal,
      actions: {
        approve: (body, finish) => {
          let remember: RememberChoice =
            body.remember === "15m"
              ? "15m"
              : body.remember === "1h"
                ? "1h"
                : body.remember === "always" || body.always === true
                  ? "always"
                  : "once";
          if (!allowTemporaryGrants && (remember === "15m" || remember === "1h")) {
            remember = "once";
          }
          finish({
            status: "approved",
            always: remember === "always",
            ...(remember === "15m" || remember === "1h" ? { remember } : {}),
          });
        },
      },
    },
    open,
  );
}

export interface DeleteRequest {
  name: string;
  purpose?: string | undefined;
  client?: string | undefined;
  timeoutSeconds?: number | undefined;
  signal?: AbortSignal | undefined;
  lockMode?: string | undefined;
}

export type DeleteDecision = "approved" | "declined" | "timeout" | "cancelled";

/** Confirms deletion of a guarded secret requested by an external MCP client. */
export function promptForDelete(request: DeleteRequest, open?: WindowOpener): Promise<DeleteDecision> {
  const timeoutSeconds = request.timeoutSeconds ?? 120;
  // Deleting never unlocks the vault, so always signal needsUnlock: false.
  const lockData = resolveLockPromptData({ needsUnlock: false, lockMode: request.lockMode });
  return openSession<DeleteDecision>(
    {
      page: "approve",
      data: {
        mode: "delete",
        ...lockData,
        client: request.client ?? "",
        command: "",
        cwd: "",
        shell: "",
        secrets: [{ name: request.name, purpose: request.purpose }],
        timeoutSeconds,
      },
      timeoutSeconds,
      closed: "declined",
      timedOut: "timeout",
      cancelled: "cancelled",
      signal: request.signal,
      actions: {
        approve: (_body, finish) => finish("approved"),
      },
    },
    open,
  );
}

export interface ActionTexts {
  /** Who is asking for what, e.g. "hushkey CLI 请求改名". */
  from: string;
  title: string;
  /** Label of the confirming button, and what the window says once it was pressed. */
  approve: string;
  approved: string;
  warn?: string | undefined;
}

export interface ActionRequest {
  /** The wording in both languages; the page picks the one it is showing. */
  texts: { zh: ActionTexts; en: ActionTexts };
  secrets: { name: string; purpose?: string | undefined }[];
  client?: string | undefined;
  timeoutSeconds?: number | undefined;
  signal?: AbortSignal | undefined;
  needsUnlock?: boolean | undefined;
  lockMode?: string | undefined;
}

/**
 * Confirms something that changes or exports stored secrets without running a command: deleting
 * several, renaming, overwriting, exporting to a public key. One-time, never remembered, and the
 * window opens with the focus on Decline.
 */
export function promptForAction(request: ActionRequest, open?: WindowOpener): Promise<DeleteDecision> {
  const timeoutSeconds = request.timeoutSeconds ?? 120;
  const lockData = resolveLockPromptData(request);
  return openSession<DeleteDecision>(
    {
      page: "approve",
      data: {
        mode: "delete",
        ...lockData,
        texts: request.texts,
        client: request.client ?? "hushkey CLI",
        command: "",
        cwd: "",
        shell: "",
        secrets: request.secrets,
        timeoutSeconds,
      },
      timeoutSeconds,
      closed: "declined",
      timedOut: "timeout",
      cancelled: "cancelled",
      signal: request.signal,
      actions: {
        approve: (_body, finish) => finish("approved"),
      },
    },
    open,
  );
}

export interface RevealRequest {
  scope: "one" | "all";
  count: number;
  target?: string | undefined;
  secrets: { name: string; purpose?: string | undefined }[];
  client?: string | undefined;
  timeoutSeconds?: number | undefined;
  signal?: AbortSignal | undefined;
  needsUnlock?: boolean | undefined;
  lockMode?: string | undefined;
}

export type RevealDecision = "approved" | "declined" | "timeout" | "cancelled";

/** Confirms local plaintext reveal (`hushkey get` / `hushkey dump`). Always one-time, never cached. */
export function promptForReveal(request: RevealRequest, open?: WindowOpener): Promise<RevealDecision> {
  const timeoutSeconds = request.timeoutSeconds ?? 120;
  const lockData = resolveLockPromptData(request);
  return openSession<RevealDecision>(
    {
      page: "approve",
      data: {
        mode: "reveal",
        ...lockData,
        scope: request.scope,
        count: request.count,
        target: request.target ?? "stdout",
        client: request.client ?? "hushkey CLI",
        command: "",
        cwd: "",
        shell: "",
        secrets: request.secrets,
        timeoutSeconds,
      },
      timeoutSeconds,
      closed: "declined",
      timedOut: "timeout",
      cancelled: "cancelled",
      signal: request.signal,
      actions: {
        approve: (_body, finish) => finish("approved"),
      },
    },
    open,
  );
}

export interface PassphraseRequest {
  mode: "export" | "import" | "lock" | "unlock" | "hybrid-lock";
  file?: string | undefined;
  count?: number | undefined;
  signal?: AbortSignal | undefined;
  needsUnlock?: boolean | undefined;
  lockMode?: string | undefined;
}

/**
 * Asks for a backup passphrase and hands it to `use`. When `use` throws a PageError the window
 * shows it and lets the user try again; its return value ends the session.
 */
export function promptForPassphrase<R>(
  { signal, ...request }: PassphraseRequest,
  use: (passphrase: string) => Promise<R>,
  open?: WindowOpener,
): Promise<{ status: "done"; result: R } | { status: "declined" } | { status: "timeout" }> {
  type Outcome = { status: "done"; result: R } | { status: "declined" } | { status: "timeout" };
  const lockData = resolveLockPromptData(request);
  return openSession<Outcome>(
    {
      page: "passphrase",
      data: { ...request, ...lockData, timeoutSeconds: 600 },
      timeoutSeconds: 600,
      closed: { status: "declined" },
      timedOut: { status: "timeout" },
      cancelled: { status: "declined" },
      signal,
      actions: {
        submit: async (body, finish) => {
          const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";
          if (!passphrase) throw new PageError("empty");
          try {
            const result = await use(passphrase);
            finish({ status: "done", result });
            return { ok: true, result };
          } catch (error) {
            if (error instanceof PageError) throw error;
            throw new PageError(error instanceof Error && error.message ? error.message : "failed");
          }
        },
      },
    },
    open,
  );
}

// ---- Desktop Control Center (`hushkey ui`) ---------------------------------------------

export interface ManagerSaveInput {
  name: string;
  /** Present when atomically renaming and saving an existing secret in one operation. */
  newName?: string | undefined;
  value?: string | undefined;
  purpose?: string | undefined;
  group?: string | undefined;
  /** Absent when editing a secret whose remaining lifetime should stay as it is. */
  expires?: Expiry | undefined;
  confirm: boolean;
  /** When adding a new secret (`create: true`), must be true to overwrite an existing name. */
  overwrite?: boolean | undefined;
  /** True when creating a brand-new secret (enables overwrite collision check). */
  create?: boolean | undefined;
}

export interface ManagerStatus {
  vaultVersion: number;
  lockMode: string;
  v1Entries: number;
  v2Entries: number;
  unlockedCached?: boolean | undefined;
  unfingerprinted?: number | undefined;
  secretCount?: number | undefined;
  unguardedCount?: number | undefined;
  latestBackupAt?: string | null | undefined;
  changedSinceBackup?: number | undefined;
  defaultBackupPubKey?: string | null | undefined;
  staleCopies?: string[] | undefined;
  dataDir?: string | undefined;
  damaged?: string | undefined;
  canRecover?: boolean | undefined;
  version?: string | undefined;
}

export interface ManagerImportEnvInput {
  text: string;
  group?: string | undefined;
  purpose?: string | undefined;
  expires: Expiry;
  confirm: boolean;
  overwrite: boolean;
}

export interface ManagerBackupInput {
  mode: "passphrase" | "pqc";
  passphrase?: string | undefined;
  pubKeyContent?: string | undefined;
  signKeyContent?: string | undefined;
}

export interface ManagerKeygenInput {
  name: string;
}

export interface ManagerImportBackupInput {
  content: string;
  passphrase?: string | undefined;
  privateKeyContent?: string | undefined;
  verifyPubKeyContent?: string | undefined;
  overwrite: boolean;
}

export interface ManagerLockInput {
  mode: "hello" | "passphrase" | "hybrid";
  passphrase?: string | undefined;
}

export interface ManagerSetupInput {
  client?: string | undefined;
  all?: boolean | undefined;
  dryRun?: boolean | undefined;
  repair?: boolean | undefined;
}

export interface ManagerAutostartStatus {
  supported: boolean;
  enabled: boolean;
  command?: string | undefined;
}

export interface ManagerHandlers {
  list: () => Promise<unknown>;
  reveal: (name: string, signal?: AbortSignal) => Promise<string>;
  update: (name: string, confirm: boolean, signal?: AbortSignal) => Promise<unknown>;
  save?: ((input: ManagerSaveInput, signal?: AbortSignal) => Promise<unknown>) | undefined;
  rename?: ((from: string, to: string, signal?: AbortSignal) => Promise<SecretMeta>) | undefined;
  revoke?: ((name: string, target?: { client: string; cwd: string }, signal?: AbortSignal) => Promise<boolean>) | undefined;
  revokeAll?: ((signal?: AbortSignal) => Promise<number>) | undefined;
  status?: (() => ManagerStatus | Promise<ManagerStatus>) | undefined;
  relock?: (() => void | Promise<void>) | undefined;
  /** Legacy raw-text clipboard callback kept for compatibility with minimal test doubles. */
  copy?: ((text: string) => Promise<boolean>) | undefined;
  /** Preferred backend-only copy by secret name: decrypts, writes Win+V-excluded clipboard with auto-clear, and logs audit. */
  copySecret?: ((name: string, signal?: AbortSignal) => Promise<boolean>) | undefined;
  remove: (name: string) => Promise<unknown>;
  removeMany?: ((names: string[]) => Promise<string[]>) | undefined;
  updateMany?:
    | ((
        names: string[],
        patch: { confirm?: boolean; group?: string },
        signal?: AbortSignal,
      ) => Promise<{ updated: string[] }> | { updated: string[] })
    | undefined;
  revealPath?: ((filePath: string) => Promise<boolean> | boolean) | undefined;
  activity?:
    | ((query?: {
        limit?: number | undefined;
        offset?: number | undefined;
        event?: string | undefined;
        name?: string | undefined;
        category?: string | undefined;
        badOnly?: boolean | undefined;
        client?: string | undefined;
        query?: string | undefined;
      }) => unknown)
    | undefined;
  importEnvPreview?: ((input: ManagerImportEnvInput, signal?: AbortSignal) => Promise<unknown>) | undefined;
  importEnvApply?: ((input: ManagerImportEnvInput, signal?: AbortSignal) => Promise<unknown>) | undefined;
  lock?: ((input: ManagerLockInput, signal?: AbortSignal) => Promise<unknown>) | undefined;
  unlock?: ((input: { passphrase?: string | undefined }, signal?: AbortSignal) => Promise<unknown>) | undefined;
  backup?: ((input: ManagerBackupInput, signal?: AbortSignal) => Promise<unknown>) | undefined;
  listBackups?: (() => Promise<unknown> | unknown) | undefined;
  keygen?: ((input: ManagerKeygenInput) => Promise<unknown>) | undefined;
  inspectBackup?: ((content: string) => unknown) | undefined;
  importBackup?: ((input: ManagerImportBackupInput, signal?: AbortSignal) => Promise<unknown>) | undefined;
  migrate?: ((signal?: AbortSignal) => Promise<unknown>) | undefined;
  cleanStale?: (() => Promise<unknown> | unknown) | undefined;
  recover?: (() => Promise<unknown>) | undefined;
  clients?: (() => Promise<unknown> | unknown) | undefined;
  setup?: ((input: ManagerSetupInput) => Promise<unknown> | unknown) | undefined;
  doctor?: (() => Promise<unknown> | unknown) | undefined;
  httpStatus?: (() => Promise<unknown> | unknown) | undefined;
  autostart?: (() => Promise<ManagerAutostartStatus> | ManagerAutostartStatus) | undefined;
  setAutostart?: ((enabled: boolean) => Promise<ManagerAutostartStatus> | ManagerAutostartStatus) | undefined;
}

/** The desktop vault control center: stays open until closed. */
export function openManager(actions: ManagerHandlers, open?: WindowOpener): Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  const name = (body: Record<string, unknown>) => {
    if (typeof body.name !== "string" || !body.name.trim()) throw new PageError("invalid");
    return body.name;
  };
  const wrap = async <R>(fn: () => Promise<R> | R): Promise<R> => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof PageError) throw error;
      throw new PageError(error instanceof Error && error.message ? error.message : "failed");
    }
  };
  const parseImportEnvInput = (body: Record<string, unknown>): ManagerImportEnvInput => {
    const text = typeof body.text === "string" ? body.text : "";
    if (!text.trim()) throw new PageError("Paste or choose a .env / JSON file first.");
    const expires = EXPIRY_CHOICES.find((choice) => choice === body.expires) ?? "never";
    const group = typeof body.group === "string" && body.group.trim() ? body.group.trim().slice(0, 40) : undefined;
    const purpose = typeof body.purpose === "string" && body.purpose.trim() ? body.purpose.trim().slice(0, 500) : undefined;
    return { text, group, purpose, expires, confirm: body.confirm !== false, overwrite: body.overwrite === true };
  };

  return openSession<void>(
    {
      page: "manage",
      data: {
        choices: EXPIRY_CHOICES,
        canSave: Boolean(actions.save),
        canRename: Boolean(actions.rename),
        canRevoke: Boolean(actions.revoke),
        canRevokeAll: Boolean(actions.revokeAll),
        canStatus: Boolean(actions.status),
        canRelock: Boolean(actions.relock),
        canActivity: Boolean(actions.activity),
        canBatchRemove: Boolean(actions.removeMany),
        canBatchUpdate: Boolean(actions.updateMany),
        canRevealPath: Boolean(actions.revealPath),
        canImportEnv: Boolean(actions.importEnvPreview && actions.importEnvApply),
        canSecurity: Boolean(actions.lock || actions.unlock || actions.backup || actions.importBackup || actions.migrate || actions.keygen),
        canLock: Boolean(actions.lock && actions.unlock),
        canBackup: Boolean(actions.backup),
        canKeygen: Boolean(actions.keygen),
        canImportBackup: Boolean(actions.importBackup),
        canMigrate: Boolean(actions.migrate),
        canCleanStale: Boolean(actions.cleanStale),
        canRecover: Boolean(actions.recover),
        canClients: Boolean(actions.clients || actions.setup || actions.doctor || (actions.autostart && actions.setAutostart)),
        canSetup: Boolean(actions.setup),
        canDoctor: Boolean(actions.doctor),
        canHttpStatus: Boolean(actions.httpStatus),
        canAutostart: Boolean(actions.autostart && actions.setAutostart),
        backendCopy: Boolean(actions.copySecret),
      },
      timeoutSeconds: null,
      closed: undefined,
      timedOut: undefined,
      onClose: () => controller.abort(),
      actions: {
        list: () => wrap(() => actions.list()),
        reveal: (body) => wrap(async () => ({ value: await actions.reveal(name(body), signal) })),
        update: (body) => wrap(() => actions.update(name(body), body.confirm === true, signal)),
        ...(actions.save
          ? {
              save: (body) =>
                wrap(async () => {
                  const rawName = name(body);
                  const newName = typeof body.newName === "string" && body.newName.trim() ? body.newName.trim() : undefined;
                  const expires = EXPIRY_CHOICES.find((choice) => choice === body.expires);
                  if (body.expires !== undefined && !expires) throw new PageError("invalid");
                  const rawValue = typeof body.value === "string" ? body.value.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "") : undefined;
                  if (rawValue !== undefined) {
                    if (!rawValue.trim()) throw new PageError("invalid");
                    if (Buffer.byteLength(rawValue) > 64 * 1024) throw new PageError("Value exceeds the 64 KB size limit.");
                  }
                  const purpose = typeof body.purpose === "string" ? body.purpose.trim().slice(0, 500) : undefined;
                  const group = typeof body.group === "string" ? body.group.trim().slice(0, 40) : undefined;
                  return await actions.save!(
                    {
                      name: rawName,
                      value: rawValue,
                      purpose,
                      expires,
                      confirm: body.confirm !== false,
                      ...(newName !== undefined ? { newName } : {}),
                      ...(group !== undefined ? { group } : {}),
                      ...(body.overwrite === true ? { overwrite: true } : {}),
                      ...(body.create === true ? { create: true } : {}),
                    },
                    signal,
                  );
                }),
            }
          : {}),
        ...(actions.rename
          ? {
              rename: (body) =>
                wrap(async () => {
                  const from = typeof body.from === "string" ? body.from.trim() : "";
                  const to = typeof body.to === "string" ? body.to.trim() : "";
                  if (!from || !to) throw new PageError("invalid");
                  return await actions.rename!(from, to, signal);
                }),
            }
          : {}),
        ...(actions.revoke || actions.revokeAll
          ? {
              revoke: (body) =>
                wrap(async () => {
                  if (body.all === true && actions.revokeAll) {
                    const count = await actions.revokeAll(signal);
                    return { ok: true, count };
                  }
                  if (!actions.revoke) throw new PageError("unsupported");
                  const secretName = name(body);
                  let target: { client: string; cwd: string } | undefined;
                  if (body.target && typeof body.target === "object") {
                    const t = body.target as Record<string, unknown>;
                    if (typeof t.client === "string" && typeof t.cwd === "string") {
                      target = { client: t.client, cwd: t.cwd };
                    }
                  }
                  const ok = await actions.revoke(secretName, target, signal);
                  return { ok };
                }),
            }
          : {}),
        ...(actions.status ? { status: () => wrap(() => actions.status!()) } : {}),
        ...(actions.relock
          ? {
              relock: () =>
                wrap(async () => {
                  await actions.relock!();
                  return { ok: true };
                }),
            }
          : {}),
        copy: (body) =>
          wrap(async () => {
            if (typeof body.name === "string" && body.name.trim() && actions.copySecret) {
              const ok = await actions.copySecret(body.name.trim(), signal);
              if (!ok) throw new PageError("Could not write to clipboard.");
              return { ok: true, autoClearSeconds: 30 };
            }
            const value = typeof body.value === "string" ? body.value : "";
            if (!value) throw new PageError("invalid");
            const sensitive = body.sensitive !== false;
            const ok =
              !sensitive
                ? await copyToClipboard(value, { sensitive: false, clearAfterMs: 0 })
                : actions.copy
                  ? await actions.copy(value)
                  : await copyToClipboard(value, { sensitive: true, clearAfterMs: 30_000 });
            if (!ok) throw new PageError("Could not write to clipboard.");
            return { ok: true, autoClearSeconds: sensitive ? 30 : 0 };
          }),
        remove: (body) =>
          wrap(async () => {
            if (Array.isArray(body.names) && body.names.length > 0) {
              const names = body.names.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
              if (names.length === 0) throw new PageError("invalid");
              if (actions.removeMany) {
                const deleted = await actions.removeMany(names);
                return { ok: true, deleted };
              }
              for (const item of names) await actions.remove(item);
              return { ok: true, deleted: names };
            }
            await actions.remove(name(body));
            return { ok: true };
          }),
        ...(actions.activity
          ? {
              activity: (body) =>
                wrap(() => {
                  const limit = typeof body.limit === "number" && Number.isInteger(body.limit) && body.limit > 0 ? Math.min(body.limit, 1000) : undefined;
                  const offset = typeof body.offset === "number" && Number.isInteger(body.offset) && body.offset >= 0 ? body.offset : undefined;
                  const event = typeof body.event === "string" && body.event.trim() ? body.event.trim() : undefined;
                  const filterName = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;
                  const category = typeof body.category === "string" && body.category.trim() ? body.category.trim() : undefined;
                  const badOnly = body.badOnly === true ? true : undefined;
                  const client = typeof body.client === "string" && body.client.trim() ? body.client.trim() : undefined;
                  const query = typeof body.query === "string" && body.query.trim() ? body.query.trim() : undefined;
                  return actions.activity!({ limit, offset, event, name: filterName, category, badOnly, client, query });
                }),
            }
          : {}),
        ...(actions.importEnvPreview ? { "import-env-preview": (body) => wrap(() => actions.importEnvPreview!(parseImportEnvInput(body), signal)) } : {}),
        ...(actions.importEnvApply ? { "import-env-apply": (body) => wrap(() => actions.importEnvApply!(parseImportEnvInput(body), signal)) } : {}),
        ...(actions.lock
          ? {
              lock: (body) =>
                wrap(async () => {
                  const mode = body.mode;
                  if (mode !== "hello" && mode !== "passphrase" && mode !== "hybrid") throw new PageError("invalid");
                  const passphrase = typeof body.passphrase === "string" ? body.passphrase : undefined;
                  return await actions.lock!({ mode, passphrase }, signal);
                }),
            }
          : {}),
        ...(actions.unlock
          ? {
              unlock: (body) =>
                wrap(async () => {
                  const passphrase = typeof body.passphrase === "string" ? body.passphrase : undefined;
                  return await actions.unlock!({ passphrase }, signal);
                }),
            }
          : {}),
        ...(actions.updateMany
          ? {
              "batch-update": (body) =>
                wrap(async () => {
                  if (!Array.isArray(body.names) || body.names.length === 0 || body.names.length > 200) {
                    throw new PageError("invalid");
                  }
                  const names: string[] = [];
                  for (const item of body.names) {
                    if (typeof item !== "string" || !item.trim()) throw new PageError("invalid");
                    names.push(item.trim());
                  }
                  if (body.confirm !== undefined && typeof body.confirm !== "boolean") throw new PageError("invalid");
                  if (body.group !== undefined && typeof body.group !== "string") throw new PageError("invalid");
                  const hasConfirm = typeof body.confirm === "boolean";
                  const hasGroup = typeof body.group === "string";
                  if (!hasConfirm && !hasGroup) throw new PageError("invalid");
                  if (hasGroup && (body.group as string).length > 64) throw new PageError("invalid");
                  const patch: { confirm?: boolean; group?: string } = {
                    ...(hasConfirm ? { confirm: body.confirm as boolean } : {}),
                    ...(hasGroup ? { group: (body.group as string).trim() } : {}),
                  };
                  const result = await actions.updateMany!(names, patch, signal);
                  return { ok: true, updated: result.updated };
                }),
            }
          : {}),
        ...(actions.revealPath
          ? {
              "reveal-path": (body) =>
                wrap(async () => {
                  const filePath = typeof body.path === "string" ? body.path.trim() : "";
                  if (!filePath) throw new PageError("invalid");
                  const ok = await actions.revealPath!(filePath);
                  return { ok: Boolean(ok) };
                }),
            }
          : {}),
        "set-prefs": (body) =>
          wrap(() => {
            const theme = body.theme === "light" || body.theme === "dark" || body.theme === "auto" ? body.theme : undefined;
            const lang = body.lang === "zh" || body.lang === "en" ? body.lang : undefined;
            const density = body.density === "comfortable" || body.density === "compact" ? body.density : undefined;
            const pinned = body.pinned !== undefined ? sanitizePinned(body.pinned) : undefined;
            return writeUiPrefs({
              ...(theme ? { theme } : {}),
              ...(lang ? { lang } : {}),
              ...(density ? { density } : {}),
              ...(pinned !== undefined ? { pinned } : {}),
            });
          }),
        ...(actions.listBackups ? { "list-backups": () => wrap(() => actions.listBackups!()) } : {}),
        ...(actions.backup
          ? {
              backup: (body) =>
                wrap(async () => {
                  const mode = body.mode === "pqc" ? "pqc" : "passphrase";
                  const passphrase = typeof body.passphrase === "string" ? body.passphrase : undefined;
                  const pubKeyContent = typeof body.pubKeyContent === "string" && body.pubKeyContent.trim() ? body.pubKeyContent : undefined;
                  const signKeyContent = typeof body.signKeyContent === "string" && body.signKeyContent.trim() ? body.signKeyContent : undefined;
                  return await actions.backup!({ mode, passphrase, pubKeyContent, signKeyContent }, signal);
                }),
            }
          : {}),
        ...(actions.keygen
          ? {
              keygen: (body) =>
                wrap(async () => {
                  const keyName = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "hushkey-pqc";
                  return await actions.keygen!({ name: keyName });
                }),
            }
          : {}),
        ...(actions.inspectBackup
          ? {
              "inspect-backup": (body) =>
                wrap(() => {
                  const content = typeof body.content === "string" ? body.content : "";
                  if (!content.trim()) throw new PageError("invalid");
                  return actions.inspectBackup!(content);
                }),
            }
          : {}),
        ...(actions.importBackup
          ? {
              "import-backup": (body) =>
                wrap(async () => {
                  const content = typeof body.content === "string" ? body.content : "";
                  if (!content.trim()) throw new PageError("invalid");
                  const passphrase = typeof body.passphrase === "string" ? body.passphrase : undefined;
                  const privateKeyContent = typeof body.privateKeyContent === "string" && body.privateKeyContent.trim() ? body.privateKeyContent : undefined;
                  const verifyPubKeyContent = typeof body.verifyPubKeyContent === "string" && body.verifyPubKeyContent.trim() ? body.verifyPubKeyContent : undefined;
                  return await actions.importBackup!(
                    {
                      content,
                      passphrase,
                      privateKeyContent,
                      verifyPubKeyContent,
                      overwrite: body.overwrite === true,
                    },
                    signal,
                  );
                }),
            }
          : {}),
        ...(actions.migrate ? { migrate: () => wrap(() => actions.migrate!(signal)) } : {}),
        ...(actions.cleanStale ? { "clean-stale": () => wrap(() => actions.cleanStale!()) } : {}),
        ...(actions.recover ? { recover: () => wrap(() => actions.recover!()) } : {}),
        ...(actions.clients ? { clients: () => wrap(() => actions.clients!()) } : {}),
        ...(actions.setup
          ? {
              setup: (body) =>
                wrap(() =>
                  actions.setup!({
                    client: typeof body.client === "string" && body.client.trim() ? body.client.trim() : undefined,
                    all: body.all === true,
                    dryRun: body.dryRun === true,
                    repair: body.repair === true,
                  }),
                ),
            }
          : {}),
        ...(actions.doctor ? { doctor: () => wrap(() => actions.doctor!()) } : {}),
        ...(actions.httpStatus ? { "http-status": () => wrap(() => actions.httpStatus!()) } : {}),
        ...(actions.autostart ? { "autostart-status": () => wrap(() => actions.autostart!()) } : {}),
        ...(actions.setAutostart
          ? {
              autostart: (body) =>
                wrap(() => {
                  if (typeof body.enabled !== "boolean") throw new PageError("invalid");
                  return actions.setAutostart!(body.enabled);
                }),
            }
          : {}),
      },
    },
    open,
  );
}
