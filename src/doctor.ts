import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { get as httpGet } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findClientConfigs, type ClientConfig } from "./clients.js";
import { windowBackend } from "./dialog.js";
import { runtimePqcCapabilities } from "./pqc.js";
import { availableShells, defaultShell, type Shell } from "./runner.js";
import { dataDir, isSideVault, vaultStatus, type LockMode } from "./vault.js";
import { VERSION } from "./version.js";

const DEFAULT_HTTP_HOST = "127.0.0.1";
const DEFAULT_HTTP_PORT = 18_488;
const MAX_HEALTHZ_BYTES = 64 * 1024;

export interface HttpServiceProbe {
  reachable: boolean;
  url: string;
  version?: string | undefined;
  versionMismatch?: boolean | undefined;
  hardened?: boolean | undefined;
  activeRequests?: number | undefined;
  skipped?: boolean | undefined;
}

function isLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

function parseEnvHttpPort(): number {
  const rawEnv = process.env["HUSHKEY_HTTP_PORT"]?.trim();
  if (rawEnv && /^\d+$/.test(rawEnv)) {
    const parsed = Number(rawEnv);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) {
      return parsed;
    }
  }
  return DEFAULT_HTTP_PORT;
}

/**
 * Read-only loopback health probe against a local `hushkey serve-http` `/healthz` endpoint.
 * Never sends `Origin` or `Authorization` headers, and skips probing when running against a
 * disposable side vault unless an explicit port is supplied.
 */
export async function probeHttpService(options?: {
  host?: string | undefined;
  port?: number | undefined;
  timeoutMs?: number | undefined;
}): Promise<HttpServiceProbe> {
  const rawHost = options?.host?.trim() || DEFAULT_HTTP_HOST;
  const hostForUrl = rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
  const hostname = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;

  const explicitPort = options?.port;
  if (explicitPort !== undefined && (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65_535)) {
    return { reachable: false, url: `http://${hostForUrl}:${String(explicitPort)}/healthz` };
  }
  const port = explicitPort ?? parseEnvHttpPort();
  const url = `http://${hostForUrl}:${port}/healthz`;

  if (!isLoopbackHost(rawHost)) {
    return { reachable: false, url, skipped: true };
  }

  if (isSideVault() && explicitPort === undefined) {
    return { reachable: false, url, skipped: true };
  }

  const timeoutMs =
    options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : 350;

  return new Promise<HttpServiceProbe>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (probe: HttpServiceProbe) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(probe);
    };

    const req = httpGet(
      {
        hostname,
        port,
        path: "/healthz",
        agent: false,
        headers: { connection: "close" },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish({ reachable: false, url });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          if (size > MAX_HEALTHZ_BYTES) {
            req.destroy();
            finish({ reachable: false, url });
            return;
          }
          chunks.push(buf);
        });
        res.on("error", () => finish({ reachable: false, url }));
        res.on("end", () => {
          try {
            const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              finish({ reachable: false, url });
              return;
            }
            const rec = parsed as Record<string, unknown>;
            if (rec.ok !== true || rec.service !== "hushkey" || rec.transport !== "streamable-http") {
              finish({ reachable: false, url });
              return;
            }
            const version = typeof rec.version === "string" ? rec.version : undefined;
            const versionMismatch = typeof version === "string" && version !== VERSION;
            const hardened = typeof rec.hardened === "boolean" ? rec.hardened : undefined;
            const activeRequests =
              typeof rec.activeRequests === "number" && Number.isFinite(rec.activeRequests)
                ? rec.activeRequests
                : undefined;
            finish({
              reachable: true,
              url,
              ...(version !== undefined ? { version } : {}),
              versionMismatch,
              ...(hardened !== undefined ? { hardened } : {}),
              ...(activeRequests !== undefined ? { activeRequests } : {}),
            });
          } catch {
            finish({ reachable: false, url });
          }
        });
      },
    );

    timer = setTimeout(() => {
      req.destroy();
      finish({ reachable: false, url });
    }, timeoutMs);
    timer.unref();

    req.on("error", () => finish({ reachable: false, url }));
  });
}

/** Checks whether the runtime OpenSSL version string is at least 3.5.0 (required for native Argon2id / ML-KEM / ML-DSA). */
export function isOpenSsl35Plus(opensslVersion: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(opensslVersion.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 3 || (major === 3 && minor >= 5);
}

/** Probes `hushkey-window --version` with a short timeout; returns undefined if unsupported or unreachable. */
export function probeNativeVersion(exePath: string): string | undefined {
  try {
    const out = execFileSync(exePath, ["--version"], {
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const firstLine = out.split(/\r?\n/, 1)[0]?.trim() ?? "";
    const cleaned = firstLine.replace(/^(?:hushkey-window\s+)?v?/i, "").trim();
    return /^\d+\.\d+\.\d+(?:[-+][^\s]+)?$/.test(cleaned) ? cleaned : undefined;
  } catch {
    return undefined;
  }
}

function describeVaultFormat(vault: ReturnType<typeof vaultStatus>): string {
  if (vault.v1Entries > 0) {
    const noun = vault.v1Entries === 1 ? "entry" : "entries";
    if (vault.v2Entries > 0 || vault.vaultVersion === 2) {
      return `v2 + ${vault.v1Entries} legacy v1 ${noun}; run \`hushkey migrate\``;
    }
    return `v1, ${vault.v1Entries} legacy v1 ${noun}; run \`hushkey migrate\``;
  }
  return "v2, AES-256-GCM + HKDF-SHA-512";
}

function describeLockMode(mode: LockMode): string {
  switch (mode) {
    case "none":
      return "in the system credential store, unlocked (readable by any same-user program; `hushkey lock --hybrid` or `hushkey lock --passphrase` for post-quantum lock)";
    case "hello-v1":
      return "hello-v1: legacy Windows Hello RSA-2048 + SHA-256 (quantum-vulnerable; run `hushkey unlock` then `hushkey lock --hybrid`)";
    case "hello-v2":
      return "hello-v2: Windows Hello RSA-2048 + HKDF-SHA-512 (local biometric/PIN protected; classical RSA-2048 is not post-quantum; recommend `--hybrid` for full PQC)";
    case "passphrase":
      return "passphrase: post-quantum symmetric lock (Argon2id + HKDF-SHA-512 + AES-256-GCM, CNSA 2.0 aligned)";
    case "hybrid":
      return "hybrid: post-quantum hybrid lock (Windows Hello + Argon2id + HKDF-SHA-512 + AES-256-GCM)";
  }
}

/** The newest file in the backup directory, if there is one. */
export function latestBackup(): { file: string; at: number } | undefined {
  const dir = process.env.HUSHKEY_BACKUP_DIR ?? join(dataDir(), "backups");
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({ file: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)[0];
  } catch {
    return undefined;
  }
}

/**
 * Win32 FileSystemRights bitmask strictly covering write, delete, and ACL-modification bits:
 * WriteData (0x2) | AppendData (0x4) | WriteExtendedAttributes (0x10) |
 * DeleteSubdirectoriesAndFiles (0x40) | WriteAttributes (0x100) |
 * Delete (0x10000) | ChangePermissions (0x40000) | TakeOwnership (0x80000).
 * Excludes ReadAndExecute (0x000200A9) and Synchronize (0x00100000).
 */
export const ACL_WRITE_MASK = 0x000d_0156;

/** Returns true iff a Win32 FileSystemRights bitmask grants write, delete, or ACL-modification access. */
export function isWritableAclRights(rights: number): boolean {
  return (rights & ACL_WRITE_MASK) !== 0;
}

/** Accounts other than administrators that may change the files hushkey runs from. Windows only. */
export function looseInstallAcl(root: string): string[] {
  if (process.platform !== "win32") return [];
  const psExe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$acl = Get-Acl -LiteralPath $env:HUSHKEY_ACL_TARGET",
    "$targets = @(@('Authenticated Users', [System.Security.Principal.WellKnownSidType]::AuthenticatedUserSid), @('BUILTIN\\Users', [System.Security.Principal.WellKnownSidType]::BuiltinUsersSid), @('Everyone', [System.Security.Principal.WellKnownSidType]::WorldSid))",
    "$sids = @{}",
    "foreach ($t in $targets) { $sids[(New-Object System.Security.Principal.SecurityIdentifier($t[1], $null)).Value] = $t[0] }",
    "$mask = 0x000D0156",
    "$found = New-Object System.Collections.Generic.HashSet[string]",
    "foreach ($r in $acl.Access) { if ($r.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }; if (([int]$r.FileSystemRights -band $mask) -eq 0) { continue }; try { $sid = $r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value; if ($sids.ContainsKey($sid)) { [void]$found.Add($sids[$sid]) } } catch {} }",
    "$found | ForEach-Object { Write-Output $_ }",
  ].join("; ");
  try {
    const out = execFileSync(existsSync(psExe) ? psExe : "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
      env: { ...process.env, HUSHKEY_ACL_TARGET: root },
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    // Fallback to icacls if PowerShell is unavailable or timed out.
  }
  try {
    const out = execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), [root], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const loose = new Set<string>();
    for (const line of out.split(/\r?\n/)) {
      const match = /(Authenticated Users|BUILTIN\\Users|Everyone|\*?S-1-5-11|\*?S-1-5-32-545|\*?S-1-1-0):((?:\([A-Z,]+\))+)/.exec(line);
      if (match && /(?:[(,])(?:F|M|W|WD|AD|WA|WEA|DC|D|WDAC|WO)(?:[,)])/.test(match[2]!)) {
        const who = match[1]!;
        if (who.endsWith("S-1-5-11")) loose.add("Authenticated Users");
        else if (who.endsWith("S-1-5-32-545")) loose.add("BUILTIN\\Users");
        else if (who.endsWith("S-1-1-0")) loose.add("Everyone");
        else loose.add(who);
      }
    }
    return [...loose];
  } catch {
    return [];
  }
}

/** Earlier copies of the vault lying next to it: same master key, older settings, and whatever was deleted since. */
export function staleVaultCopies(): string[] {
  try {
    return readdirSync(dataDir()).filter(
      (name) =>
        /^vault[.-].*(bak|backup)/i.test(name) ||
        /^vault\.json\.\d+\.[0-9a-f]+\.tmp$/.test(name) ||
        /^vault\.json\.damaged-/i.test(name),
    );
  } catch {
    return [];
  }
}

/** Counts non-empty JSONL activity lines without parsing every entry. */
function countActivityLines(): number {
  try {
    const content = readFileSync(join(dataDir(), "activity.jsonl"), "utf8");
    let count = 0;
    let start = 0;
    while (start < content.length) {
      const nl = content.indexOf("\n", start);
      const end = nl === -1 ? content.length : nl;
      if (content.slice(start, end).trim().length > 0) count++;
      if (nl === -1) break;
      start = nl + 1;
    }
    return count;
  } catch {
    return 0;
  }
}

export type DoctorWindowReport =
  | ReturnType<typeof windowBackend>
  | (ReturnType<typeof windowBackend> & { version: string | null; versionMismatch: boolean });

export interface DoctorReport {
  version: string;
  node: string;
  openssl: string;
  openssl35Plus: boolean;
  healthy: boolean;
  vault: ReturnType<typeof vaultStatus> | { error: string };
  crypto: ReturnType<typeof runtimePqcCapabilities> & { openssl35Plus: boolean };
  window: DoctorWindowReport;
  shells: { available: Shell[]; default: Shell };
  activityCount: number;
  clients: ClientConfig[];
  warnings: string[];
  latestBackupAt: string | null;
  changedSinceBackup: number;
  staleCopies: string[];
}

/** Collects a complete structured health and crypto inventory report for CLI and desktop UI consumers. */
export function collectDoctorReport(): DoctorReport {
  const warnings: string[] = [];
  let healthy = true;
  let vaultReport: ReturnType<typeof vaultStatus> | { error: string };
  const crypto = runtimePqcCapabilities();
  const openssl35Plus = isOpenSsl35Plus(crypto.openssl);
  const backup = latestBackup();
  const latestBackupAt = backup ? new Date(backup.at).toISOString() : null;
  let changedSinceBackup = 0;
  const staleCopies = staleVaultCopies();

  try {
    const vault = vaultStatus();
    vaultReport = vault;
    if (vault.secrets > 0) {
      if (vault.lockMode === "none" && vault.masterKey) {
        warnings.push("The master key is unlocked: any program running as you can read it. `hushkey lock` puts it behind Windows Hello or a passphrase.");
      }
      if (vault.unguarded > 0) {
        warnings.push(`${vault.unguarded} of ${vault.secrets} secrets can be used by a command without a window asking first. \`hushkey ui\` shows them under the "no ask" filter.`);
      }
      if (!backup) {
        changedSinceBackup = vault.secrets;
        warnings.push("No backup found. If Windows Hello is reset or this disk fails the secrets are gone; run `hushkey backup` and keep the file somewhere else.");
      } else {
        const since = vault.changes.filter((at) => Date.parse(at) > backup.at).length;
        changedSinceBackup = since;
        if (since > 0) warnings.push(`${since} secrets were stored or changed after the last backup (${new Date(backup.at).toISOString().slice(0, 10)}). Run \`hushkey backup\`.`);
      }
      if (vault.unfingerprinted > 0) {
        warnings.push(`${vault.unfingerprinted} secrets have no fingerprint yet, so \`hushkey dupes\` cannot compare them; \`hushkey migrate\` adds them with one unlock.`);
      }
    }
    if (staleCopies.length > 0) {
      warnings.push(`Old copies of the vault sit next to it (${staleCopies.join(", ")}). They open with the same master key and still hold earlier settings and deleted secrets; delete them once a backup exists.`);
    }
    if (!vault.masterKey && vault.secrets > 0) {
      healthy = false;
    }
  } catch (error) {
    healthy = false;
    const message = error instanceof Error ? error.message : String(error);
    vaultReport = { error: message };
  }

  const backend = windowBackend();
  const nativeVersion = backend.kind === "native" && backend.path ? probeNativeVersion(backend.path) : undefined;
  const nativeVersionMismatch = Boolean(nativeVersion && nativeVersion !== VERSION);
  const windowReport: DoctorWindowReport =
    backend.kind === "native"
      ? { ...backend, version: nativeVersion ?? null, versionMismatch: nativeVersionMismatch }
      : backend;

  const shells = availableShells();
  const shellDefault = defaultShell();
  const activityCount = countActivityLines();

  const clients = findClientConfigs(fileURLToPath(new URL("./cli.js", import.meta.url)));
  const soft = clients.filter((config) => config.state === "here" && !config.hardened).map((config) => config.client);
  if (soft.length > 0) {
    warnings.push(`${soft.join(", ")} start the server without --disable-sigusr1, which lets another program attach a debugger and read an unlocked key. \`hushkey setup --all --repair\` adds it.`);
  }
  const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
  const loose = existsSync(packageRoot) ? looseInstallAcl(packageRoot) : [];
  if (loose.length > 0) {
    warnings.push(`${packageRoot} can be modified by ${loose.join(", ")}: the code and pages hushkey runs are not protected from other accounts. \`pwsh -NoProfile -File scripts/harden-install-acl.ps1 -Apply\` in the hushkey repository fixes that.`);
  }

  return {
    version: VERSION,
    node: process.versions.node,
    openssl: crypto.openssl,
    openssl35Plus,
    healthy,
    vault: vaultReport,
    crypto: { ...crypto, openssl35Plus },
    window: windowReport,
    shells: { available: shells, default: shellDefault },
    activityCount,
    clients,
    warnings,
    latestBackupAt,
    changedSinceBackup,
    staleCopies,
  };
}

/** Prints what hushkey found on this machine, including a CNSA 2.0 crypto inventory. Returns false when secrets cannot be used as things stand. */
export function doctor(options?: { json?: boolean }): boolean {
  const report = collectDoctorReport();

  if (options?.json) {
    console.log(JSON.stringify(report, null, 2));
    return report.healthy;
  }

  const inventoryRows: [string, string][] = [];
  const envRows: [string, string][] = [];

  if ("error" in report.vault) {
    inventoryRows.push(["vault", `UNREADABLE: ${report.vault.error}`]);
  } else {
    const vault = report.vault;
    const countText = `${vault.secrets} ${vault.secrets === 1 ? "secret" : "secrets"}`;
    inventoryRows.push(["vault", `${vault.path} (${countText}; ${describeVaultFormat(vault)})`]);
    if (vault.masterKey) {
      inventoryRows.push(["master key", describeLockMode(vault.lockMode)]);
    } else if (vault.secrets === 0) {
      inventoryRows.push(["master key", "not created yet; the first saved secret creates it"]);
    } else {
      inventoryRows.push(["master key", "MISSING: stored secrets cannot be decrypted. Restore a backup with `hushkey import`."]);
    }
  }

  const algorithms = [
    `AES-256-GCM:${report.crypto.aes256Gcm ? "ok" : "no"}`,
    `SHA-512:${report.crypto.sha512 ? "ok" : "no"}`,
    `Argon2id:${report.crypto.argon2id ? "ok" : "no"}`,
    `ML-KEM-1024:${report.crypto.mlKem1024 ? "ok" : "no"}`,
    `ML-DSA-87:${report.crypto.mlDsa87 ? "ok" : "no"}`,
  ].join(", ");
  const opensslStatus = report.openssl35Plus ? "OpenSSL 3.5+ ready" : "requires OpenSSL 3.5+";
  inventoryRows.push(["crypto", `${report.crypto.cnsa2Ready ? "CNSA 2.0 ready" : "partial PQC support"} (OpenSSL ${report.openssl}, ${opensslStatus}; ${algorithms})`]);

  const nativeWindowDesc = () => {
    if (report.window.kind === "native" && "version" in report.window && report.window.version) {
      const warn = report.window.versionMismatch ? ` (WARNING: native v${report.window.version} != CLI v${report.version}; rebuild native/)` : "";
      return `native v${report.window.version}${warn}, ${report.window.path}`;
    }
    return `native (version unknown; rebuild native/), ${report.window.path}`;
  };

  envRows.push([
    "window",
    report.window.kind === "native"
      ? nativeWindowDesc()
      : report.window.kind === "browser"
        ? `browser app window, ${report.window.path} (build native/ for the frameless window)`
        : "default browser tab (no Edge or Chrome found)",
  ]);

  envRows.push(["shells", `${report.shells.available.join(", ")}; default ${report.shells.default}`]);
  envRows.push(["activity", `${report.activityCount} entries`]);

  for (const config of report.clients) {
    const state = config.state === "here" ? "registered" : config.state === "elsewhere" ? "registered, but points at another copy" : "not registered";
    envRows.push([config.client, `${state}, ${config.path}`]);
  }

  console.log(`hushkey ${report.version}, Node ${report.node}, OpenSSL ${report.openssl} (${opensslStatus})`);
  const width = Math.max(...inventoryRows.map(([label]) => label.length), ...envRows.map(([label]) => label.length));
  console.log("Crypto inventory (CNSA 2.0)");
  for (const [label, value] of inventoryRows) console.log(`  ${label.padEnd(width)}  ${value}`);
  console.log("Environment");
  for (const [label, value] of envRows) console.log(`  ${label.padEnd(width)}  ${value}`);
  if (report.warnings.length > 0) {
    console.log("Worth fixing");
    for (const warning of report.warnings) console.log(`  - ${warning}`);
  }
  return report.healthy;
}
