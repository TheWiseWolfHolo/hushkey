import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { readActivity, record, type Activity, type ActivityCategory } from "./audit.js";
import { findClientConfigs, formatClientName, setupClients } from "./clients.js";
import { copyToClipboard } from "./clipboard.js";
import { openManager, PageError, preferEnglishUi, type ManagerAutostartStatus, type ManagerHandlers } from "./dialog.js";
import { collectDoctorReport, findDefaultPqcPublicKey, latestBackup, listBackupFiles, probeHttpService, staleVaultCopies } from "./doctor.js";
import { ensurePrivateDir, writeFilePrivate } from "./fsx.js";
import { findNativeWindow } from "./native.js";
import { generatePqcKeypair, verifyPublicBundle, type PqcPrivateBundle, type PqcPublicBundle } from "./pqc.js";
import {
  cleanStaleVaultCopies,
  dataDir,
  deleteSecret,
  deleteSecrets,
  disableLock,
  enableHelloLock,
  enableHybridLock,
  enablePassphraseLock,
  expiryToDate,
  exportVault,
  exportVaultPqc,
  importVault,
  importVaultPqc,
  inspectBackup,
  isSideVault,
  isUnlockedCached,
  listSecrets,
  migrateVault,
  normalizeName,
  peekSecret,
  readRuntimeState,
  recoverVault,
  relockAllProcesses,
  renameSecret,
  revokeAllTemporaryAccess,
  revokeTemporaryAccess,
  saveSecretAtomic,
  SecretExistsError,
  setSecrets,
  updateSecret,
  updateSecrets,
  vaultLockMode,
  vaultStatus,
  WrongPassphraseError,
  type Expiry,
} from "./vault.js";
import { VERSION } from "./version.js";

/**
 * Reads NAME=VALUE lines (dotenv) or a JSON object of NAME to value (or NAME to { value, purpose }, the
 * shape `hushkey dump --format json` writes). Entries with an empty value are left out.
 */
export function parseEnvText(text: string): { name: string; value: string; purpose?: string }[] {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return Object.entries(parsed).flatMap(([name, raw]) => {
      if (typeof raw === "string") return raw ? [{ name, value: raw }] : [];
      if (raw && typeof raw === "object" && typeof (raw as { value?: unknown }).value === "string") {
        const item = raw as { value: string; purpose?: unknown };
        return item.value
          ? [{ name, value: item.value, ...(typeof item.purpose === "string" && item.purpose ? { purpose: item.purpose } : {}) }]
          : [];
      }
      return [];
    });
  }
  const items: { name: string; value: string }[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2]!;
    const double = /^"((?:\\.|[^"\\])*)"\s*(?:#.*)?$/.exec(value);
    const single = /^'([^']*)'\s*(?:#.*)?$/.exec(value);
    if (double) value = double[1]!.replace(/\\([nr"\\])/g, (_all, ch: string) => (ch === "n" ? "\n" : ch === "r" ? "\r" : ch));
    else if (single) value = single[1]!;
    else value = value.replace(/\s+#.*$/, "").trim();
    if (value) items.push({ name: match[1]!, value });
  }
  return items;
}

export function parseKeyBundleText<T extends { format?: string }>(rawText: string, expectedFormat: string, label: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Could not parse ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || (parsed as { format?: string }).format !== expectedFormat) {
    throw new Error(`Not a valid ${label} (expected "${expectedFormat}").`);
  }
  return parsed as T;
}

export function formatBackupTimestamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** Ensures parent directory exists and destination path is writable before prompting the user. */
export function prepareExportFile(file: string, force: boolean): void {
  if (existsSync(file)) {
    let isDir = false;
    try {
      isDir = statSync(file).isDirectory();
    } catch {}
    if (isDir) throw new Error(`${file} is a directory.`);
    if (!force) throw new Error(`${file} already exists. Pass --force to overwrite it.`);
    try {
      accessSync(file, constants.W_OK);
    } catch {
      throw new Error(`Cannot write to ${file}: permission denied.`);
    }
  }
  const parent = dirname(file);
  mkdirSync(parent, { recursive: true });
  try {
    accessSync(parent, constants.W_OK);
  } catch {
    throw new Error(`Cannot write to directory ${parent}: permission denied.`);
  }
}

function uniqueBackupFile(dir: string): string {
  const base = `hushkey-backup-${formatBackupTimestamp()}`;
  let candidate = join(dir, `${base}.json`);
  for (let suffix = 1; existsSync(candidate) && suffix < 100; suffix++) {
    candidate = join(dir, `${base}-${suffix}.json`);
  }
  return candidate;
}

const AUTOSTART_REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const AUTOSTART_REG_VALUE = "Hushkey";

function getAutostartTarget(): { nativeExe: string; command: string } | undefined {
  if (process.platform !== "win32" || Boolean(process.env.HUSHKEY_HOME) || isSideVault()) return undefined;
  const nativeExe = findNativeWindow();
  if (!nativeExe) return undefined;
  return { nativeExe, command: `"${nativeExe}" --tray` };
}

function queryAutostartValue(): string | undefined {
  try {
    const out = execFileSync("reg.exe", ["query", AUTOSTART_REG_KEY, "/v", AUTOSTART_REG_VALUE], {
      windowsHide: true,
      timeout: 4000,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    for (const line of out.split(/\r?\n/)) {
      const match = /^\s*Hushkey\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line);
      if (match?.[1]) return match[1].trim();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function expandWinEnv(raw: string): string {
  return raw.replace(/%([^%]+)%/g, (match, key: string) => {
    const upper = key.toUpperCase();
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toUpperCase() === upper && typeof v === "string") return v;
    }
    return match;
  });
}

/** Checks that a Windows Run registry command targets `nativeExe` with `--tray`. */
export function matchesAutostartValue(regValue: string, nativeExe: string): boolean {
  const trimmed = regValue.replace(/^[\0\s]+|[\0\s]+$/g, "");
  if (!trimmed) return false;
  const expanded = process.platform === "win32" ? expandWinEnv(trimmed) : trimmed;
  const norm = (p: string) => resolve(p).replace(/\//g, "\\").toLowerCase();
  const expectedExe = norm(nativeExe);

  let exePart: string;
  let rest: string;
  if (expanded.startsWith('"')) {
    const endQuote = expanded.indexOf('"', 1);
    if (endQuote === -1) return false;
    exePart = expanded.slice(1, endQuote);
    rest = expanded.slice(endQuote + 1);
  } else {
    const trayMatch = /\s--tray(?=\s|$)/i.exec(expanded);
    if (!trayMatch) return false;
    exePart = expanded.slice(0, trayMatch.index).trim();
    rest = expanded.slice(trayMatch.index);
  }
  if (!exePart) return false;
  if (norm(exePart) !== expectedExe) return false;
  return /(?:^|\s)--tray(?=\s|$)/i.test(rest);
}

function readAutostartStatus(): ManagerAutostartStatus {
  const target = getAutostartTarget();
  if (!target) return { supported: false, enabled: false };
  const existing = queryAutostartValue();
  const enabled = Boolean(existing && matchesAutostartValue(existing, target.nativeExe));
  return {
    supported: true,
    enabled,
    ...(enabled && existing ? { command: existing } : {}),
  };
}

function writeAutostartStatus(enabled: boolean): ManagerAutostartStatus {
  const target = getAutostartTarget();
  if (!target) return { supported: false, enabled: false };
  if (enabled) {
    execFileSync(
      "reg.exe",
      ["add", AUTOSTART_REG_KEY, "/v", AUTOSTART_REG_VALUE, "/t", "REG_SZ", "/d", target.command, "/f"],
      {
        windowsHide: true,
        timeout: 4000,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      },
    );
    return { supported: true, enabled: true, command: target.command };
  }
  try {
    execFileSync("reg.exe", ["delete", AUTOSTART_REG_KEY, "/v", AUTOSTART_REG_VALUE, "/f"], {
      windowsHide: true,
      timeout: 4000,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  } catch (error) {
    const stderr =
      error && typeof error === "object" && "stderr" in error && typeof (error as { stderr?: unknown }).stderr === "string"
        ? (error as { stderr: string }).stderr
        : "";
    const notFound = /unable to find|not found|找不到/i.test(stderr) || queryAutostartValue() === undefined;
    if (!notFound) throw error;
  }
  return { supported: true, enabled: false };
}

function mgrUnlockReason(zhAction: string, enAction: string): string {
  return preferEnglishUi() ? `Hushkey · ${enAction}` : `Hushkey · ${zhAction}`;
}

const VALID_ACTIVITY_CATEGORIES = new Set<ActivityCategory>(["all", "run", "denied", "change", "changes", "reveal", "security"]);

/**
 * Builds the full Control Center handler set. Isolated in this module so `cli.ts`, `mcp.ts`, and
 * `http-server.ts` never import or invoke raw vault mutation primitives outside `guard.ts`.
 */
export function createManagerHandlers(cliPath: string): ManagerHandlers {
  const knownRevealablePaths = new Set<string>();
  const canonicalPathKey = (filePath: string) => (process.platform === "win32" ? resolve(filePath).toLowerCase() : resolve(filePath));

  const parseBatch = (input: {
    text: string;
    group?: string | undefined;
    purpose?: string | undefined;
    expires: Expiry;
    confirm: boolean;
  }) => {
    const invalid: string[] = [];
    const byName = new Map<string, { name: string; value: string; purpose?: string }>();
    for (const item of parseEnvText(input.text)) {
      let normalized: string;
      try {
        normalized = normalizeName(item.name);
      } catch {
        invalid.push(item.name.slice(0, 64));
        continue;
      }
      byName.set(normalized, { ...item, name: normalized });
    }
    const items = [...byName.values()];
    if (items.length === 0) throw new Error("Nothing to import: no NAME=VALUE or JSON entries matched.");
    const expiresAt = expiryToDate(input.expires);
    const batch = items.map((item) => ({
      name: item.name,
      value: item.value,
      purpose: item.purpose ?? input.purpose,
      group: input.group,
      client: "hushkey",
      expiresAt,
      confirm: input.confirm,
    }));
    return { batch, invalid };
  };

  return {
    list: async () => {
      try {
        return (await listSecrets()).map((secret) => ({ ...secret, client: formatClientName(secret.client) }));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/damaged|Unrecognized vault|Unsupported vault/i.test(msg)) return [];
        throw error;
      }
    },
    activity: (query) => {
      const cat = query?.category && VALID_ACTIVITY_CATEGORIES.has(query.category as ActivityCategory)
        ? (query.category as ActivityCategory)
        : undefined;
      return readActivity({
        limit: query?.limit ?? 300,
        offset: query?.offset,
        event: query?.event as Activity["event"] | undefined,
        name: query?.name ? normalizeName(query.name) : undefined,
        category: cat,
        badOnly: query?.badOnly,
        client: query?.client,
        query: query?.query,
      });
    },
    reveal: async (rawName, signal) => {
      const name = normalizeName(rawName);
      const value = await peekSecret(name, signal, mgrUnlockReason(`查看明文 (${name})`, `Reveal secret (${name})`));
      record({ event: "reveal", secrets: [name], client: "hushkey", detail: "view" });
      return value;
    },
    copySecret: async (rawName, signal) => {
      const name = normalizeName(rawName);
      const value = await peekSecret(name, signal, mgrUnlockReason(`复制密钥 (${name})`, `Copy secret (${name})`));
      const ok = await copyToClipboard(value, { sensitive: true, clearAfterMs: 30_000 });
      if (ok) record({ event: "reveal", secrets: [name], client: "hushkey", detail: "copy" });
      return ok;
    },
    update: async (rawName, confirm, signal) => {
      const name = normalizeName(rawName);
      const meta = await updateSecret(name, { confirm }, signal, mgrUnlockReason(`更新策略 (${name})`, `Update policy (${name})`));
      record({ event: "update", secrets: [name], client: "hushkey", detail: `confirm=${confirm}` });
      return meta;
    },
    save: async ({ name: rawName, newName: rawNewName, value, purpose, group, expires, confirm, overwrite, create }, signal) => {
      const fromName = normalizeName(rawName);
      const toName = rawNewName ? normalizeName(rawNewName) : fromName;
      try {
        const outcome = await saveSecretAtomic(
          {
            name: fromName,
            ...(toName !== fromName ? { newName: toName } : {}),
            ...(value !== undefined ? { value } : {}),
            ...(purpose !== undefined ? { purpose } : {}),
            ...(group !== undefined ? { group } : {}),
            ...(expires !== undefined ? { expiresAt: expiryToDate(expires) } : {}),
            confirm,
            overwrite,
            create,
            client: "hushkey",
            reason: mgrUnlockReason(`保存密钥 (${toName})`, `Save secret (${toName})`),
          },
          signal,
        );
        if (outcome.renamed) {
          record({ event: "rename", secrets: [fromName, outcome.meta.name], client: "hushkey" });
        }
        if (outcome.stored) {
          record({ event: "store", secrets: [outcome.meta.name], client: "hushkey" });
        } else if (outcome.changed.length > 0) {
          record({ event: "update", secrets: [outcome.meta.name], client: "hushkey", detail: outcome.changed.join(", ") });
        }
        return outcome.meta;
      } catch (error) {
        if (error instanceof SecretExistsError) throw new PageError("exists");
        throw error;
      }
    },
    rename: async (from, to, signal) => {
      const fromName = normalizeName(from);
      const toName = normalizeName(to);
      const meta = await renameSecret(fromName, toName, signal, mgrUnlockReason(`密钥改名 (${fromName} → ${toName})`, `Rename secret (${fromName} → ${toName})`));
      record({ event: "rename", secrets: [fromName, toName], client: "hushkey" });
      return meta;
    },
    revoke: async (name, target, signal) => {
      const normalized = normalizeName(name);
      const revoked = await revokeTemporaryAccess(normalized, target, signal, mgrUnlockReason(`撤销放行 (${normalized})`, `Revoke grant (${normalized})`));
      if (revoked) {
        record({
          event: "revoke",
          secrets: [normalized],
          client: "hushkey",
          detail: target ? `${target.client} in ${target.cwd}` : "all grants",
        });
      }
      return revoked;
    },
    revokeAll: async (signal) => {
      const count = await revokeAllTemporaryAccess(signal, mgrUnlockReason("撤销全部临时放行", "Revoke all temporary grants"));
      if (count > 0) record({ event: "revoke", secrets: [], client: "hushkey", detail: `all grants (${count} secrets)` });
      return count;
    },
    status: () => {
      const rt = readRuntimeState();
      const crossProcessUnlocked = Boolean(rt?.unlockedUntilMs && rt.unlockedUntilMs > Date.now());
      try {
        const s = vaultStatus();
        const backup = latestBackup();
        const latestBackupAt = backup ? new Date(backup.at).toISOString() : null;
        const changedSinceBackup =
          s.secrets === 0
            ? 0
            : !backup
              ? s.secrets
              : s.changes.filter((at) => Date.parse(at) > backup.at).length;
        const staleCopies = staleVaultCopies();
        return {
          vaultVersion: s.vaultVersion,
          lockMode: s.lockMode,
          v1Entries: s.v1Entries,
          v2Entries: s.v2Entries,
          unlockedCached: isUnlockedCached() || crossProcessUnlocked,
          unfingerprinted: s.unfingerprinted,
          secretCount: s.secrets,
          unguardedCount: s.unguarded,
          latestBackupAt,
          changedSinceBackup,
          defaultBackupPubKey: findDefaultPqcPublicKey() ?? null,
          staleCopies,
          dataDir: dataDir(),
          version: VERSION,
        };
      } catch (error) {
        let lockMode = "none";
        try {
          lockMode = vaultLockMode();
        } catch {}
        return {
          vaultVersion: 2,
          lockMode,
          v1Entries: 0,
          v2Entries: 0,
          unlockedCached: isUnlockedCached() || crossProcessUnlocked,
          defaultBackupPubKey: findDefaultPqcPublicKey() ?? null,
          dataDir: dataDir(),
          version: VERSION,
          damaged: error instanceof Error ? error.message : String(error),
          canRecover: existsSync(join(dataDir(), "vault.json.prev")),
        };
      }
    },
    relock: () => {
      relockAllProcesses();
    },
    copy: (text) => copyToClipboard(text, { sensitive: true, clearAfterMs: 30_000 }),
    remove: async (rawName) => {
      const name = normalizeName(rawName);
      if (await deleteSecret(name)) record({ event: "delete", secrets: [name], client: "hushkey" });
    },
    removeMany: async (rawNames) => {
      const normalized = [...new Set(rawNames.map((item) => normalizeName(item)))];
      const deleted = await deleteSecrets(normalized);
      for (const name of deleted) record({ event: "delete", secrets: [name], client: "hushkey" });
      return deleted;
    },
    updateMany: async (rawNames, patch, signal) => {
      const normalized = [...new Set(rawNames.map((item) => normalizeName(item)))];
      const changes: { confirm?: boolean; group?: string } = {
        ...(patch.confirm !== undefined ? { confirm: patch.confirm } : {}),
        ...(patch.group !== undefined ? { group: patch.group.trim() } : {}),
      };
      if (changes.confirm === undefined && changes.group === undefined) {
        return { updated: [] };
      }
      const reason =
        normalized.length === 1
          ? mgrUnlockReason(`批量更新 (${normalized[0]})`, `Batch update (${normalized[0]})`)
          : mgrUnlockReason(`批量更新 (${normalized.length} 把密钥)`, `Batch update (${normalized.length} secrets)`);
      const updated = await updateSecrets(normalized, changes, signal, reason);
      if (updated.length > 0) {
        const parts: string[] = [];
        if (changes.confirm !== undefined) parts.push(`confirm=${changes.confirm}`);
        if (changes.group !== undefined) parts.push(`group=${changes.group || "(none)"}`);
        record({ event: "update", secrets: updated, client: "hushkey", detail: parts.join(", ") });
      }
      return { updated };
    },
    revealPath: (targetPath) => {
      const raw = targetPath.trim();
      if (!raw || raw.includes("\0")) throw new Error("Invalid file path.");
      const resolved = resolve(raw);
      const isKnown = knownRevealablePaths.has(canonicalPathKey(resolved));
      const allowedRoots = [resolve(dataDir())];
      const backupRoot = resolve(process.env.HUSHKEY_BACKUP_DIR ?? join(dataDir(), "backups"));
      if (canonicalPathKey(backupRoot) !== canonicalPathKey(allowedRoots[0]!)) {
        allowedRoots.push(backupRoot);
      }
      const isInsideRoot = (root: string, target: string) => {
        const rel = relative(root, target);
        return rel !== "" && rel !== "." && !rel.startsWith("..") && !isAbsolute(rel);
      };
      if (!isKnown && !allowedRoots.some((root) => isInsideRoot(root, resolved))) {
        throw new Error("Path is outside allowed Hushkey locations.");
      }
      if (!existsSync(resolved)) {
        throw new Error("File no longer exists.");
      }
      if (!isKnown) {
        const realTarget = realpathSync(resolved);
        const insideAnyRealRoot = allowedRoots.some((root) => {
          if (!existsSync(root)) return false;
          try {
            return isInsideRoot(realpathSync(root), realTarget);
          } catch {
            return false;
          }
        });
        if (!insideAnyRealRoot) {
          throw new Error("Path is outside allowed Hushkey locations.");
        }
        if (!statSync(realTarget).isFile()) {
          throw new Error("Path must be a file.");
        }
      } else if (!statSync(resolved).isFile()) {
        throw new Error("Path must be a file.");
      }
      const child =
        process.platform === "win32"
          ? spawn("explorer.exe", [`/select,${resolved}`], { detached: true, stdio: "ignore", windowsHide: false })
          : process.platform === "darwin"
            ? spawn("open", ["-R", resolved], { detached: true, stdio: "ignore" })
            : spawn("xdg-open", [dirname(resolved)], { detached: true, stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
      return true;
    },
    importEnvPreview: async (input, signal) => {
      const { batch, invalid } = parseBatch(input);
      const plan = await setSecrets(batch, {
        overwrite: input.overwrite,
        dryRun: true,
        signal,
        reason: mgrUnlockReason(`预览批量导入 (${batch.length} 条)`, `Preview batch import (${batch.length} items)`),
      });
      return { ...plan, invalid, total: batch.length };
    },
    importEnvApply: async (input, signal) => {
      const { batch, invalid } = parseBatch(input);
      const done = await setSecrets(batch, {
        overwrite: input.overwrite,
        signal,
        reason: mgrUnlockReason(`批量导入 (${batch.length} 条)`, `Batch import (${batch.length} items)`),
      });
      const names = [...done.added, ...done.replaced];
      if (names.length > 0) {
        record({
          event: "import",
          secrets: names,
          client: "hushkey",
          detail: `ui import-env, ${done.added.length} new, ${done.replaced.length} replaced`,
        });
      }
      return { ...done, invalid };
    },
    lock: async ({ mode, passphrase }, signal) => {
      const currentMode = vaultLockMode();
      if (currentMode !== "none") throw new Error(`The vault is already locked (${currentMode}). Unlock it first.`);
      if (mode === "hello") {
        await enableHelloLock(signal);
        record({ event: "lock", secrets: [], client: "hushkey", detail: "hello-v2" });
        return { ok: true, mode: "hello-v2" };
      }
      if (!passphrase || passphrase.length < 8) throw new PageError("Passphrase must be at least 8 characters.");
      if (mode === "passphrase") {
        await enablePassphraseLock(passphrase);
        record({ event: "lock", secrets: [], client: "hushkey", detail: "passphrase" });
        return { ok: true, mode: "passphrase" };
      }
      await enableHybridLock(passphrase, signal);
      record({ event: "lock", secrets: [], client: "hushkey", detail: "hybrid" });
      return { ok: true, mode: "hybrid" };
    },
    unlock: async ({ passphrase }, signal) => {
      const mode = vaultLockMode();
      if (mode === "none") throw new Error("The vault is not locked.");
      const unlockReason = mgrUnlockReason("关闭密钥库锁定", "Disable vault lock");
      try {
        if (mode === "passphrase" || mode === "hybrid") {
          await disableLock(passphrase, unlockReason, signal);
        } else {
          await disableLock(undefined, unlockReason, signal);
        }
      } catch (error) {
        if (error instanceof WrongPassphraseError || (error instanceof Error && /passphrase|decrypt|tag|wrong/i.test(error.message))) {
          throw new PageError("Wrong passphrase.");
        }
        throw error;
      }
      record({ event: "unlock", secrets: [], client: "hushkey", detail: `was ${mode}` });
      return { ok: true, previousMode: mode };
    },
    listBackups: () => {
      const backups = listBackupFiles();
      for (const item of backups) {
        knownRevealablePaths.add(canonicalPathKey(item.path));
      }
      return { backups };
    },
    backup: async ({ mode, passphrase, pubKeyContent, signKeyContent }, signal) => {
      const all = await listSecrets();
      if (all.length === 0) throw new Error("Nothing to back up.");
      const targetDir = resolve(process.env.HUSHKEY_BACKUP_DIR ?? join(dataDir(), "backups"));
      ensurePrivateDir(targetDir);
      const file = uniqueBackupFile(targetDir);
      prepareExportFile(file, false);
      const exportReason = mgrUnlockReason("导出加密备份", "Export encrypted backup");
      if (mode === "pqc") {
        let pubRaw = pubKeyContent;
        if (!pubRaw) {
          const defaultPub = findDefaultPqcPublicKey();
          if (!defaultPub) throw new Error("Provide a PQC public key file (.pub.json) for ML-KEM-1024 backup.");
          pubRaw = readFileSync(defaultPub, "utf8");
        }
        const recipient = parseKeyBundleText<PqcPublicBundle>(pubRaw, "hushkey-pqc-public", "PQC public key");
        const verifiedFp = verifyPublicBundle(recipient);
        const signer = signKeyContent ? parseKeyBundleText<PqcPrivateBundle>(signKeyContent, "hushkey-pqc-private", "PQC private key") : undefined;
        const out = await exportVaultPqc(recipient, signer, exportReason, signal);
        writeFilePrivate(file, out.file);
        knownRevealablePaths.add(canonicalPathKey(file));
        record({
          event: "export",
          secrets: all.map((m) => m.name),
          client: "hushkey",
          detail: `ml-kem-1024 to ${verifiedFp.slice(0, 16)}, ${file}`,
        });
        return { file, count: out.count, mode: "ml-kem-1024", recipientFingerprint: verifiedFp };
      }
      if (!passphrase || passphrase.length < 8) throw new PageError("Passphrase must be at least 8 characters.");
      const out = await exportVault(passphrase, exportReason, signal);
      writeFilePrivate(file, out.file);
      knownRevealablePaths.add(canonicalPathKey(file));
      record({ event: "export", secrets: all.map((m) => m.name), client: "hushkey", detail: `passphrase, ${file}` });
      return { file, count: out.count, mode: "passphrase" };
    },
    keygen: async ({ name }) => {
      const prefix = name.trim();
      if (!prefix || !/^[A-Za-z0-9._-]{1,48}$/.test(prefix) || prefix === "." || prefix === "..") {
        throw new PageError("Key name may only contain letters, digits, '.', '_' and '-'.");
      }
      const keysDir = join(dataDir(), "keys");
      ensurePrivateDir(keysDir);
      const pubFile = join(keysDir, `${prefix}.pub.json`);
      const keyFile = join(keysDir, `${prefix}.key.json`);
      if (existsSync(pubFile) || existsSync(keyFile)) {
        throw new PageError(`A keypair named "${prefix}" already exists in ${keysDir}. Choose another name.`);
      }
      const { publicBundle, privateBundle } = generatePqcKeypair();
      const publicJson = `${JSON.stringify(publicBundle, null, 2)}\n`;
      const privateJson = `${JSON.stringify(privateBundle, null, 2)}\n`;
      writeFileSync(pubFile, publicJson, { mode: 0o644 });
      writeFilePrivate(keyFile, privateJson);
      knownRevealablePaths.add(canonicalPathKey(pubFile));
      knownRevealablePaths.add(canonicalPathKey(keyFile));
      return {
        fingerprint: publicBundle.fingerprint,
        publicPath: pubFile,
        privatePath: keyFile,
      };
    },
    inspectBackup: (content) => inspectBackup(content),
    importBackup: async ({ content, passphrase, privateKeyContent, verifyPubKeyContent, overwrite }, signal) => {
      const info = inspectBackup(content);
      const importReason = mgrUnlockReason("导入加密备份", "Import encrypted backup");
      if (info.mode === "ml-kem-1024") {
        if (!privateKeyContent) throw new PageError("Provide the matching PQC private key file (.key.json).");
        const privateBundle = parseKeyBundleText<PqcPrivateBundle>(privateKeyContent, "hushkey-pqc-private", "PQC private key");
        const verifySigner = verifyPubKeyContent
          ? parseKeyBundleText<PqcPublicBundle>(verifyPubKeyContent, "hushkey-pqc-public", "PQC public key")
          : undefined;
        const result = await importVaultPqc(content, privateBundle, {
          overwrite,
          ...(verifySigner ? { verifySigner } : {}),
          signal,
          reason: importReason,
        });
        if (result.added.length + result.replaced.length > 0) {
          record({ event: "import", secrets: [...result.added, ...result.replaced], client: "hushkey" });
        }
        return result;
      }
      if (!passphrase) throw new PageError("Enter the backup passphrase.");
      try {
        const result = await importVault(content, passphrase, { overwrite, signal, reason: importReason });
        if (result.added.length + result.replaced.length > 0) {
          record({ event: "import", secrets: [...result.added, ...result.replaced], client: "hushkey" });
        }
        return result;
      } catch (error) {
        if (error instanceof WrongPassphraseError) throw new PageError("Wrong passphrase, or the backup file was modified.");
        throw error;
      }
    },
    migrate: async (signal) => {
      const result = await migrateVault(mgrUnlockReason("升级密钥库格式", "Migrate vault format"), signal);
      if (result.upgraded + result.fingerprinted > 0) {
        record({
          event: "migrate",
          secrets: [],
          client: "hushkey",
          detail: `${result.upgraded} to v2, ${result.fingerprinted} fingerprinted`,
        });
      }
      return result;
    },
    cleanStale: () => ({ removed: cleanStaleVaultCopies() }),
    recover: async () => recoverVault(),
    clients: () => findClientConfigs(cliPath),
    setup: (input) => setupClients(cliPath, input),
    doctor: () => collectDoctorReport(),
    httpStatus: () => probeHttpService(),
    autostart: () => readAutostartStatus(),
    setAutostart: (enabled) => writeAutostartStatus(enabled),
  };
}

/** Opens the desktop Control Center window and waits until it is closed. */
export function openControlCenter(cliPath: string): Promise<void> {
  return openManager(createManagerHandlers(cliPath));
}
