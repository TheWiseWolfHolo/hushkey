#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readActivity, record, type Activity } from "./audit.js";
import { findClientConfigs, formatClientName, HARDEN_FLAG, setupClients } from "./clients.js";
import { PageError, preferEnglishUi, promptForPassphrase, promptForReveal, promptForSecret } from "./dialog.js";
import { doctor, findDefaultPqcPublicKey, latestBackup, probeHttpService, staleVaultCopies } from "./doctor.js";
import { writeFilePrivate } from "./fsx.js";
import { changeDetails, confirmExportToKey, confirmOverwrite, removeSecrets, renameWithConsent, type Decision } from "./guard.js";
import { formatBackupTimestamp, openControlCenter, parseEnvText, parseKeyBundleText, prepareExportFile } from "./manager.js";
import { findNativeWindow } from "./native.js";
import { generatePqcKeypair, verifyPublicBundle, type PqcPrivateBundle, type PqcPublicBundle } from "./pqc.js";
import { runStreaming, SHELLS, type Shell } from "./runner.js";
import {
  dataDir,
  disableLock,
  dumpSecrets,
  enableHelloLock,
  enableHybridLock,
  enablePassphraseLock,
  EXPIRY_CHOICES,
  expiryToDate,
  exportVault,
  exportVaultPqc,
  getMeta,
  groupKey,
  importVault,
  importVaultPqc,
  inspectBackup,
  isSideVault,
  isUnlockedCached,
  listSecrets,
  migrateVault,
  missingFingerprints,
  needsInteractiveUnlock,
  normalizeGroup,
  normalizeName,
  normalizeScopeCwd,
  peekSecret,
  readRuntimeState,
  recoverVault,
  revokeAllTemporaryAccess,
  revokeTemporaryAccess,
  searchSecrets,
  setSecret,
  setSecrets,
  vaultLockMode,
  vaultStatus,
  WrongPassphraseError,
  type SecretMeta,
} from "./vault.js";
import { VERSION } from "./version.js";

export { parseEnvText };

const HELP = `hushkey ${VERSION}: let AI agents use secrets without seeing them

Usage
  hushkey status [--json]             fast zero-unlock overview of the vault, backups, grants and HTTP service
  hushkey set <NAME> [--purpose <text>] [--group <label>] [--hint <text>] [--expires 1h|1d|7d|30d|never] [--stdin [--no-confirm]]
  hushkey import-env <FILE|-> [--only A,B] [--group <label>] [--purpose <text>] [--expires ...] [--no-confirm] [--overwrite] [--dry-run] [--json]
                                      store every NAME=VALUE of a .env file (or a JSON object) in one go, with one unlock
  hushkey ls [--query <q>] [--group <label>] [--guarded|--unguarded] [--expiring] [--json]
  hushkey search <query> [--group <label>] [--guarded|--unguarded] [--expiring] [--json]
                                      search stored secrets by name, purpose or group
  hushkey groups [--json]             list groups and secret counts
  hushkey dupes [--json]              names that hold the same value, found without decrypting
  hushkey grants [--name <NAME>] [--client <client>] [--cwd <dir>] [--revoke <NAME> | --revoke-all] [--json]
                                      list or revoke active temporary approval grants
  hushkey meta <NAME...> [--purpose <text>] [--group <label>] [--expires ...] [--confirm]
                                      change details without touching the value
  hushkey get <NAME>                  show one secret in plaintext after window confirmation
  hushkey dump [--format table|json|env] [--out <FILE>] [--force]
                                      view or export all secrets in plaintext after confirmation
  hushkey rm <NAME> [NAME...]         asks in a window first
  hushkey mv <NAME> <NEW_NAME>        asks in a window first
  hushkey run <NAME|ENV=NAME|ENV=@NAME>[,...] [--shell pwsh|powershell|bash|cmd|sh] [--raw] -- <command...>
  hushkey ui [--foreground]           open the desktop control center (detaches by default; single-instance)
  hushkey log [NAME] [-n 20] [--json] what used which secret, and how it ended
  hushkey keygen [DIR] [--name <prefix>] [--force]
                                      generate a CNSA 2.0 backup keypair (ML-KEM-1024 + ML-DSA-87)
  hushkey export [FILE] [--force] [--to <PUBKEY>] [--sign <PRIVKEY>]
                                      write a v2 passphrase (Argon2id) or ML-KEM-1024 backup
  hushkey backup [--to <PUBKEY>] [--sign <PRIVKEY>] [--dir <DIR>]
                                      timestamped backup into HUSHKEY_BACKUP_DIR or <dataDir>/backups
  hushkey import <FILE> [--overwrite] [--key <PRIVKEY>] [--verify <PUBKEY>]
                                      restore a passphrase (v1/v2) or ML-KEM-1024 backup
  hushkey lock [--hello|--passphrase|--hybrid]
                                      lock the vault with Windows Hello, PQ passphrase, or both
  hushkey unlock                      take the master key lock off again
  hushkey migrate                     upgrade legacy v1 vault entries to v2 and fingerprint entries that lack one
  hushkey recover                     put back the vault copy from before the last write
  hushkey clients [--json]            list detected AI client MCP registrations and hardening status
  hushkey setup [--client <name> | --all] [--dry-run] [--repair]
                                      register or repair hushkey MCP entries in installed AI clients
  hushkey doctor [--json]             check the vault, CNSA 2.0 crypto inventory, window and agents
  hushkey mcp                         serve the MCP tools on stdio
  hushkey serve-http [--host <addr>] [--port <num>] [--token-file <path>] [--client-header <name>] [--allowed-hosts <csv>]
                                      serve the MCP tools over local Streamable HTTP (requires bearer token)
  hushkey skill [--print | --path | --install <antigravity|claude|codex|gemini|opencode|all> [--dry-run]]
                                      locate, print, or install the bundled agent SKILL.md
  hushkey completion <pwsh|bash|zsh>  emit a shell tab-completion script
  hushkey help [command]              show general help or usage for a single command

run
  One argument after -- runs through a shell, so quote it and reference $NAME inside.
  Several arguments run the program directly with the secrets in its environment.
  ENV=@NAME writes the value to a private temporary file and sets ENV to its path.
  Output is redacted piece by piece unless --raw is given.

Every command takes -h or --help.

Vault: ${dataDir()}`;

const ALIASES: Record<string, string> = { list: "ls", delete: "rm", rename: "mv", manage: "ui", activity: "log" };

/** The usage lines of one command, cut out of the full help so the two cannot drift apart. */
function usageFor(command: string): string | undefined {
  const name = ALIASES[command] ?? command;
  const lines = HELP.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`  hushkey ${name} `) || line === `  hushkey ${name}`);
  if (start === -1) return undefined;
  let end = start + 1;
  while (end < lines.length && lines[end]!.startsWith("      ")) end++;
  const notes = name === "run" ? `\n\n${HELP.slice(HELP.indexOf("\nrun\n") + 1, HELP.indexOf("\n\nEvery command"))}` : "";
  return `Usage\n${lines.slice(start, end).join("\n")}${notes}`;
}

const CLI = { client: "hushkey CLI" };

function cliUnlockReason(zhAction: string, enAction: string): string {
  return preferEnglishUi() ? `hushkey CLI · ${enAction}` : `hushkey CLI · ${zhAction}`;
}

/** Says in the terminal why a guarded change did not happen. */
function went(decision: Decision): boolean {
  if (decision === "approved") return true;
  console.error(decision === "timeout" ? "Timed out." : decision === "cancelled" ? "Cancelled." : "Declined.");
  return false;
}

function relative(iso: string | null | undefined): string {
  if (!iso) return "-";
  const diff = Date.parse(iso) - Date.now();
  const abs = Math.abs(diff);
  const [value, unit] =
    abs < 3_570_000 ? [Math.round(abs / 60_000), "m"] : abs < 84_600_000 ? [Math.round(abs / 3_600_000), "h"] : [Math.round(abs / 86_400_000), "d"];
  return diff >= 0 ? `in ${value}${unit}` : `${value}${unit} ago`;
}

function formatTable(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  return `${[header, ...rows]
    .map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  ").trimEnd())
    .join("\n")}\n`;
}

function table(header: string[], rows: string[][]): void {
  process.stdout.write(formatTable(header, rows));
}

function formatEnvValue(value: string): string {
  if (value.length > 0 && /^[A-Za-z0-9_./:@+-]+$/.test(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
}

function formatDump(items: Array<SecretMeta & { value: string }>, format: "table" | "json" | "env"): string {
  if (format === "json") {
    const out: Record<
      string,
      {
        value: string;
        purpose?: string;
        expiresAt: string | null;
        confirm: boolean;
        createdAt: string;
        updatedAt: string;
      }
    > = {};
    for (const item of items) {
      out[item.name] = {
        value: item.value,
        ...(item.purpose !== undefined ? { purpose: item.purpose } : {}),
        expiresAt: item.expiresAt,
        confirm: item.confirm,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      };
    }
    return `${JSON.stringify(out, null, 2)}\n`;
  }
  if (format === "env") {
    return `${items.map((item) => `${item.name}=${formatEnvValue(item.value)}`).join("\n")}\n`;
  }
  const rows: string[][] = [];
  for (const item of items) {
    const lines = item.value.replace(/\r\n/g, "\n").split("\n");
    const expires = item.expiresAt ? relative(item.expiresAt) : "never";
    rows.push([item.name, lines[0] ?? "", expires, item.purpose ?? ""]);
    for (let i = 1; i < lines.length; i++) {
      rows.push(["", lines[i]!, "", ""]);
    }
  }
  return formatTable(["NAME", "VALUE", "EXPIRES", "PURPOSE"], rows);
}

const APPROVALS: Record<NonNullable<Activity["approval"]>, string> = {
  none: "no ask",
  grant: "within grant",
  once: "allowed once",
  "15m": "allowed for 15m",
  "1h": "allowed for 1h",
  always: "allowed always",
  declined: "declined",
  timeout: "no answer",
  cancelled: "cancelled",
};

function describeOutcome(entry: Activity): string {
  const parts = [entry.approval ? APPROVALS[entry.approval] : ""];
  if (entry.event === "run") {
    parts.push(entry.timedOut ? "timed out" : entry.aborted ? "aborted" : `exit ${entry.exitCode ?? "?"}`);
  }
  return parts.filter(Boolean).join(", ");
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");
}

function readKeyBundle<T extends { format?: string }>(filePath: string, expectedFormat: string, label: string): T {
  const resolved = resolve(filePath);
  let rawText: string;
  try {
    rawText = readFileSync(resolved, "utf8");
  } catch (error) {
    throw new Error(`Could not read ${label} at ${resolved}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseKeyBundleText<T>(rawText, expectedFormat, `${label} at ${resolved}`);
}

async function runExport(
  file: string,
  options: { force: boolean; to?: string | undefined; sign?: string | undefined },
): Promise<number> {
  prepareExportFile(file, options.force);
  const count = (await listSecrets()).length;
  if (count === 0) throw new Error("Nothing to export.");

  if (options.to) {
    const recipient = readKeyBundle<PqcPublicBundle>(options.to, "hushkey-pqc-public", "PQC public key");
    const verifiedFingerprint = verifyPublicBundle(recipient);
    const signer = options.sign ? readKeyBundle<PqcPrivateBundle>(options.sign, "hushkey-pqc-private", "PQC private key") : undefined;
    // Whoever holds the matching private key reads every secret, so this takes the same click as a plaintext dump.
    const all = await listSecrets();
    if (!went(await confirmExportToKey(all, verifiedFingerprint, file, CLI))) return 1;
    const backup = await exportVaultPqc(recipient, signer, cliUnlockReason("解锁以导出加密备份", "Unlock to export encrypted backup"));
    writeFilePrivate(file, backup.file);
    record({ event: "export", secrets: all.map((meta) => meta.name), client: "hushkey CLI", detail: `ml-kem-1024 to ${verifiedFingerprint.slice(0, 16)}, ${file}` });
    const signedNote = signer ? `, signed with ML-DSA-87 (${signer.fingerprint})` : "";
    console.log(`Exported ${backup.count} secrets to ${file} (CNSA 2.0 ML-KEM-1024, recipient ${verifiedFingerprint}${signedNote}).`);
    return 0;
  }

  const outcome = await promptForPassphrase({ mode: "export", file, count }, async (passphrase) => {
    const backup = await exportVault(passphrase, cliUnlockReason("解锁以导出加密备份", "Unlock to export encrypted backup"));
    writeFilePrivate(file, backup.file);
    return { file, count: backup.count };
  });
  if (outcome.status !== "done") {
    console.error(outcome.status === "declined" ? "Cancelled." : "Timed out.");
    return 1;
  }
  record({ event: "export", secrets: (await listSecrets()).map((meta) => meta.name), client: "hushkey CLI", detail: `passphrase, ${file}` });
  console.log(`Exported ${outcome.result.count} secrets to ${file} (v2 Argon2id + HKDF-SHA-512 + AES-256-GCM).`);
  return 0;
}

const SEVEN_DAYS_MS = 7 * 86_400_000;

function computeDuplicateGroups(secrets: SecretMeta[]): string[][] {
  const seen = new Set<string>();
  const sets: string[][] = [];
  for (const s of secrets) {
    if (!s.duplicateOf || seen.has(s.name)) continue;
    const set = [s.name, ...s.duplicateOf].sort();
    for (const name of set) seen.add(name);
    sets.push(set);
  }
  return sets;
}

async function renderSecretList(options: {
  group?: string | undefined;
  query?: string | undefined;
  guarded?: boolean | undefined;
  unguarded?: boolean | undefined;
  expiring?: boolean | undefined;
  json?: boolean | undefined;
}): Promise<number> {
  const wantedGroup = options.group !== undefined ? (normalizeGroup(options.group) ?? "").toLowerCase() : undefined;
  let secrets = await listSecrets();
  if (wantedGroup !== undefined) {
    secrets = secrets.filter((s) => (s.group ?? "").toLowerCase() === wantedGroup);
  }
  if (options.guarded) {
    secrets = secrets.filter((s) => s.confirm === true);
  } else if (options.unguarded) {
    secrets = secrets.filter((s) => s.confirm === false);
  }
  if (options.expiring) {
    secrets = secrets.filter((s) => s.expiresAt !== null);
  }
  if (options.query !== undefined && options.query.trim()) {
    secrets = searchSecrets(secrets, options.query);
  }
  if (options.expiring) {
    secrets = [...secrets].sort(
      (a, b) => Date.parse(a.expiresAt!) - Date.parse(b.expiresAt!) || a.name.localeCompare(b.name),
    );
  }
  if (options.json) {
    console.log(JSON.stringify(secrets, null, 2));
    return 0;
  }
  if (secrets.length === 0) {
    const filtered = Boolean(
      wantedGroup !== undefined ||
        (options.query !== undefined && options.query.trim()) ||
        options.guarded ||
        options.unguarded ||
        options.expiring,
    );
    console.log(filtered ? "No matching secrets." : "No secrets stored.");
    return 0;
  }
  const ask = (s: (typeof secrets)[number]) =>
    !s.confirm ? "no" : s.allowedUntil ? `not until ${relative(s.allowedUntil).replace("in ", "")}` : "yes";
  const grouped = secrets.some((s) => s.group);
  const duplicated = secrets.some((s) => s.duplicateOf);
  table(
    ["NAME", ...(grouped ? ["GROUP"] : []), "ASK", "EXPIRES", "LAST USED", ...(duplicated ? ["SAME VALUE AS"] : []), "PURPOSE"],
    secrets.map((s) => [
      s.name,
      ...(grouped ? [s.group ?? "-"] : []),
      ask(s),
      s.expiresAt ? relative(s.expiresAt) : "never",
      relative(s.lastUsedAt),
      ...(duplicated ? [s.duplicateOf?.join(",") ?? "-"] : []),
      s.purpose ?? "",
    ]),
  );
  return 0;
}

async function runStatusCommand(rest: string[]): Promise<number> {
  const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
  const [secrets, httpService] = await Promise.all([listSecrets(), probeHttpService()]);
  const vs = vaultStatus();
  const now = Date.now();
  const groupsCount = new Set(secrets.map((s) => groupKey(s.group)).filter(Boolean)).size;
  const duplicateGroupsCount = computeDuplicateGroups(secrets).length;
  const expiringSoonCount = secrets.filter(
    (s) => s.expiresAt !== null && Date.parse(s.expiresAt) - now <= SEVEN_DAYS_MS,
  ).length;
  const activeGrantsCount = secrets.reduce((sum, s) => sum + (s.grants?.length ?? 0), 0);
  const backup = latestBackup();
  const latestBackupAt = backup ? new Date(backup.at).toISOString() : null;
  const changedSinceBackup =
    vs.secrets === 0
      ? 0
      : !backup
        ? vs.secrets
        : vs.changes.filter((at) => Date.parse(at) > backup.at).length;
  const staleCopiesCount = staleVaultCopies().length;
  const rt = readRuntimeState();
  const sharedUnlocked =
    httpService.unlockedCached === true ||
    Boolean(!isSideVault() && rt?.unlockedUntilMs && rt.unlockedUntilMs > now);
  const unlockedCached = isUnlockedCached() || sharedUnlocked;
  const interactiveUnlock = vs.lockMode !== "none" && !unlockedCached && needsInteractiveUnlock();

  const payload = {
    version: VERSION,
    dataDir: dataDir(),
    vaultVersion: vs.vaultVersion,
    lockMode: vs.lockMode,
    unlockedCached,
    needsInteractiveUnlock: interactiveUnlock,
    secretCount: vs.secrets,
    v1Entries: vs.v1Entries,
    v2Entries: vs.v2Entries,
    unguardedCount: vs.unguarded,
    unfingerprinted: vs.unfingerprinted,
    groupsCount,
    duplicateGroupsCount,
    expiringSoonCount,
    activeGrantsCount,
    latestBackupAt,
    changedSinceBackup,
    staleCopiesCount,
    httpService,
  };

  if (values.json) {
    console.log(JSON.stringify(payload, null, 2));
    return 0;
  }

  const lockSummary =
    vs.lockMode === "none"
      ? "none (unlocked)"
      : unlockedCached
        ? `${vs.lockMode} (unlocked in session cache)`
        : `${vs.lockMode} (locked; unlock required)`;
  const secretDetails = [
    `${vs.unguarded} unguarded`,
    `${groupsCount} ${groupsCount === 1 ? "group" : "groups"}`,
    ...(duplicateGroupsCount > 0 ? [`${duplicateGroupsCount} duplicate ${duplicateGroupsCount === 1 ? "group" : "groups"}`] : []),
    ...(expiringSoonCount > 0 ? [`${expiringSoonCount} expiring <=7d`] : []),
    ...(vs.unfingerprinted > 0 ? [`${vs.unfingerprinted} unfingerprinted`] : []),
  ];
  const backupSummary = latestBackupAt
    ? `${relative(latestBackupAt)} (${latestBackupAt.slice(0, 10)}; ${changedSinceBackup} changed since)`
    : vs.secrets > 0
      ? `none (${changedSinceBackup} unbacked)`
      : "none";
  const httpSummary = httpService.reachable
    ? `running at ${httpService.url}${httpService.version ? ` (v${httpService.version})` : ""}${httpService.versionMismatch ? " [version mismatch]" : ""}`
    : httpService.skipped
      ? "skipped (side vault)"
      : `not running (${httpService.url})`;

  const rows: [string, string][] = [
    ["vault", `${dataDir()} (v${vs.vaultVersion}: ${vs.v2Entries} v2, ${vs.v1Entries} v1)`],
    ["lock", lockSummary],
    ["secrets", `${vs.secrets} total (${secretDetails.join(", ")})`],
    ["grants", `${activeGrantsCount} active`],
    ["backup", backupSummary],
    ["stale copies", staleCopiesCount > 0 ? `${staleCopiesCount} (run \`hushkey doctor\`)` : "0"],
    ["http service", httpSummary],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  console.log(`hushkey ${VERSION}`);
  for (const [label, value] of rows) {
    console.log(`  ${label.padEnd(width)}  ${value}`);
  }
  return 0;
}

async function runGroupsCommand(rest: string[]): Promise<number> {
  const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
  const secrets = await listSecrets();
  const counts = new Map<string, { group: string; count: number }>();
  let ungrouped = 0;
  for (const s of secrets) {
    const group = normalizeGroup(s.group);
    if (group) {
      const key = groupKey(group);
      const existing = counts.get(key);
      if (existing) existing.count++;
      else counts.set(key, { group, count: 1 });
    } else {
      ungrouped++;
    }
  }
  const groups = [...counts.values()].sort((a, b) => a.group.localeCompare(b.group));
  if (values.json) {
    console.log(JSON.stringify({ groups, ungrouped }, null, 2));
    return 0;
  }
  if (groups.length === 0 && ungrouped === 0) {
    console.log("No secrets stored.");
    return 0;
  }
  const rows = groups.map((g) => [g.group, String(g.count)]);
  if (ungrouped > 0) rows.push(["(ungrouped)", String(ungrouped)]);
  table(["GROUP", "SECRETS"], rows);
  return 0;
}

async function runGrantsCommand(rest: string[]): Promise<number> {
  const { values } = parseArgs({
    args: rest,
    options: {
      name: { type: "string" },
      client: { type: "string" },
      cwd: { type: "string" },
      revoke: { type: "string" },
      "revoke-all": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (values.revoke !== undefined && values["revoke-all"]) {
    throw new Error("Pass either --revoke <NAME> or --revoke-all, not both.");
  }
  if (values.name !== undefined && (values.revoke !== undefined || values["revoke-all"])) {
    throw new Error("--name cannot be combined with --revoke or --revoke-all.");
  }
  if (values["revoke-all"] && (values.client !== undefined || values.cwd !== undefined)) {
    throw new Error("--client and --cwd filters cannot be combined with --revoke-all.");
  }

  const clientRaw = values.client?.trim() || undefined;
  const clientLower = clientRaw?.toLowerCase();
  const formattedClientLower = clientRaw ? formatClientName(clientRaw)?.toLowerCase() : undefined;
  const cwdFilter = values.cwd?.trim() ? normalizeScopeCwd(values.cwd.trim()) : undefined;

  if (values.revoke !== undefined) {
    const name = normalizeName(values.revoke);
    const meta = await getMeta(name);
    if (!meta) throw new Error(`Not stored or expired: ${name}`);
    const now = Date.now();
    const activeBefore = (meta.grants ?? []).filter((g) => Date.parse(g.until) > now);
    const reason = cliUnlockReason(`解锁以撤销临时放行 (${name})`, `Unlock to revoke temporary grants (${name})`);
    let revokedCount = 0;
    let detail = "all grants";

    if (clientRaw === undefined && cwdFilter === undefined) {
      const revoked = await revokeTemporaryAccess(name, undefined, undefined, reason);
      revokedCount = revoked ? Math.max(activeBefore.length, 1) : 0;
    } else {
      const matched = activeBefore.filter((g) => {
        if (clientLower !== undefined) {
          const gLower = g.client.toLowerCase();
          if (gLower !== clientLower && (formattedClientLower === undefined || gLower !== formattedClientLower)) return false;
        }
        if (cwdFilter !== undefined) {
          if (g.cwd !== cwdFilter && normalizeScopeCwd(g.cwd) !== cwdFilter) return false;
        }
        return true;
      });
      for (const g of matched) {
        if (await revokeTemporaryAccess(name, { client: g.client, cwd: g.cwd }, undefined, reason)) {
          revokedCount++;
        }
      }
      if (clientRaw !== undefined && cwdFilter !== undefined) detail = `${formatClientName(clientRaw) ?? clientRaw} in ${cwdFilter}`;
      else if (clientRaw !== undefined) detail = `client=${formatClientName(clientRaw) ?? clientRaw}`;
      else detail = `cwd=${cwdFilter}`;
    }

    if (revokedCount > 0) {
      record({ event: "revoke", secrets: [name], client: "hushkey CLI", detail });
    }
    if (values.json) {
      console.log(JSON.stringify({ revoked: revokedCount, secret: name, secretsAffected: revokedCount > 0 ? 1 : 0 }, null, 2));
      return 0;
    }
    console.log(
      revokedCount === 0
        ? `No active temporary grants for ${name}.`
        : `Revoked ${revokedCount} temporary ${revokedCount === 1 ? "grant" : "grants"} for ${name}.`,
    );
    return 0;
  }

  if (values["revoke-all"]) {
    const before = await listSecrets();
    const withGrants = before.filter((s) => (s.grants?.length ?? 0) > 0);
    const priorGrants = withGrants.reduce((sum, s) => sum + (s.grants?.length ?? 0), 0);
    const secretsAffected = await revokeAllTemporaryAccess(
      undefined,
      cliUnlockReason("解锁以撤销全部临时放行", "Unlock to revoke all temporary grants"),
    );
    if (secretsAffected > 0) {
      record({
        event: "revoke",
        secrets: withGrants.map((s) => s.name),
        client: "hushkey CLI",
        detail: `all grants (${secretsAffected} secrets)`,
      });
    }
    const revokedGrants = secretsAffected > 0 ? Math.max(priorGrants, secretsAffected) : 0;
    if (values.json) {
      console.log(JSON.stringify({ revoked: revokedGrants, secretsAffected }, null, 2));
      return 0;
    }
    console.log(
      secretsAffected === 0
        ? "No active temporary grants to revoke."
        : `Revoked ${revokedGrants} temporary ${revokedGrants === 1 ? "grant" : "grants"} across ${secretsAffected} ${secretsAffected === 1 ? "secret" : "secrets"}.`,
    );
    return 0;
  }

  const filterName = values.name !== undefined ? normalizeName(values.name) : undefined;
  const secrets = await listSecrets();
  const grants: Array<{ secret: string; client: string; until: string; cwd: string }> = [];
  for (const s of secrets) {
    if (filterName && s.name !== filterName) continue;
    if (!s.grants || s.grants.length === 0) continue;
    for (const g of s.grants) {
      if (clientLower !== undefined && !g.client.toLowerCase().includes(clientLower)) continue;
      if (cwdFilter !== undefined && g.cwd !== cwdFilter && normalizeScopeCwd(g.cwd) !== cwdFilter) continue;
      grants.push({ secret: s.name, client: g.client, until: g.until, cwd: g.cwd });
    }
  }
  if (values.json) {
    console.log(JSON.stringify({ grants, total: grants.length }, null, 2));
    return 0;
  }
  if (grants.length === 0) {
    console.log(filterName ? `No active temporary grants for ${filterName}.` : "No active temporary grants.");
    return 0;
  }
  table(
    ["SECRET", "CLIENT", "EXPIRES", "CWD"],
    grants.map((g) => [g.secret, g.client || "-", relative(g.until), g.cwd || "-"]),
  );
  return 0;
}

function runClientsCommand(rest: string[]): number {
  const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
  const cliPath = fileURLToPath(new URL("./cli.js", import.meta.url));
  const clients = findClientConfigs(cliPath);
  if (values.json) {
    console.log(JSON.stringify(clients, null, 2));
    return 0;
  }
  if (clients.length === 0) {
    console.log("No supported agent config files found.");
    return 0;
  }
  table(
    ["CLIENT", "STATE", "TRANSPORT", "HARDENED", "PATH"],
    clients.map((c) => [
      c.client,
      c.state === "here" ? "registered" : c.state,
      c.transport ?? "-",
      c.state === "absent" ? "-" : c.hardened ? "yes" : "no",
      c.path,
    ]),
  );
  return 0;
}

const SKILL_TARGET_IDS = ["antigravity", "claude", "codex", "gemini", "opencode"] as const;
type SkillTargetId = (typeof SKILL_TARGET_IDS)[number];

function resolveSkillPath(): string {
  return join(fileURLToPath(new URL("../..", import.meta.url)), "skills", "hushkey", "SKILL.md");
}

function skillInstallTargets(skillHome: string): Array<{ id: SkillTargetId; label: string; baseDir: string; destPath: string }> {
  return [
    {
      id: "antigravity",
      label: "Antigravity CLI",
      baseDir: join(skillHome, ".gemini", "antigravity-cli"),
      destPath: join(skillHome, ".gemini", "antigravity-cli", "skills", "hushkey", "SKILL.md"),
    },
    {
      id: "claude",
      label: "Claude Code",
      baseDir: join(skillHome, ".claude"),
      destPath: join(skillHome, ".claude", "skills", "hushkey", "SKILL.md"),
    },
    {
      id: "codex",
      label: "Codex",
      baseDir: join(skillHome, ".codex"),
      destPath: join(skillHome, ".codex", "skills", "hushkey", "SKILL.md"),
    },
    {
      id: "gemini",
      label: "Gemini CLI",
      baseDir: join(skillHome, ".gemini"),
      destPath: join(skillHome, ".gemini", "skills", "hushkey", "SKILL.md"),
    },
    {
      id: "opencode",
      label: "OpenCode",
      baseDir: join(skillHome, ".config", "opencode"),
      destPath: join(skillHome, ".config", "opencode", "skills", "hushkey", "SKILL.md"),
    },
  ];
}

function runSkillCommand(rest: string[]): number {
  const { values } = parseArgs({
    args: rest,
    options: {
      print: { type: "boolean" },
      path: { type: "boolean" },
      install: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  const modeCount = [Boolean(values.print), Boolean(values.path), values.install !== undefined].filter(Boolean).length;
  if (modeCount > 1) {
    throw new Error("Pass at most one of --print, --path, or --install <target>.");
  }
  if (values["dry-run"] && values.install === undefined) {
    throw new Error("--dry-run applies only with --install <target>.");
  }

  const skillPath = resolveSkillPath();
  const exists = existsSync(skillPath);

  if (values.print) {
    if (!exists) throw new Error(`Bundled SKILL.md not found at ${skillPath}.`);
    process.stdout.write(readFileSync(skillPath, "utf8"));
    return 0;
  }

  if (values.install !== undefined) {
    if (!exists) throw new Error(`Bundled SKILL.md not found at ${skillPath}.`);
    const content = readFileSync(skillPath, "utf8");
    const rawTarget = values.install.trim().toLowerCase();
    const skillHome = process.env.HUSHKEY_SKILL_HOME?.trim()
      ? resolve(process.env.HUSHKEY_SKILL_HOME.trim())
      : homedir();
    const allTargets = skillInstallTargets(skillHome);

    let selected: typeof allTargets;
    if (rawTarget === "all") {
      selected = allTargets.filter((t) => existsSync(t.baseDir));
      if (selected.length === 0) {
        console.log("No installed client directories found (pass an explicit target such as --install claude to create one).");
        return 0;
      }
    } else {
      const match = allTargets.find((t) => t.id === rawTarget);
      if (!match) {
        throw new Error(
          `Unknown skill target "${values.install}". Expected one of: ${SKILL_TARGET_IDS.join(", ")}, all.`,
        );
      }
      selected = [match];
    }

    const dryRun = Boolean(values["dry-run"]);
    const rows: string[][] = [];
    for (const target of selected) {
      let current: string | undefined;
      if (existsSync(target.destPath)) {
        try {
          current = readFileSync(target.destPath, "utf8");
        } catch {
          current = undefined;
        }
      }
      let action: "installed" | "unchanged" | "would-install";
      if (current === content) {
        action = "unchanged";
      } else if (dryRun) {
        action = "would-install";
      } else {
        mkdirSync(dirname(target.destPath), { recursive: true });
        writeFileSync(target.destPath, content, "utf8");
        action = "installed";
      }
      rows.push([target.label, action, target.destPath]);
    }
    table(["CLIENT", "ACTION", "PATH"], rows);
    return 0;
  }

  console.log(`${skillPath} (${exists ? "exists" : "missing"})`);
  return exists ? 0 : 1;
}

const COMPLETION_COMMANDS = [
  "status",
  "set",
  "import-env",
  "ls",
  "search",
  "groups",
  "dupes",
  "grants",
  "meta",
  "get",
  "dump",
  "rm",
  "mv",
  "run",
  "ui",
  "log",
  "keygen",
  "export",
  "backup",
  "import",
  "lock",
  "unlock",
  "migrate",
  "recover",
  "clients",
  "setup",
  "doctor",
  "mcp",
  "serve-http",
  "skill",
  "completion",
  "help",
] as const;

const COMPLETION_FLAGS: Record<string, readonly string[]> = {
  status: ["--json", "--help"],
  set: ["--purpose", "--group", "--hint", "--expires", "--stdin", "--no-confirm", "--help"],
  "import-env": ["--only", "--group", "--purpose", "--expires", "--no-confirm", "--overwrite", "--dry-run", "--json", "--help"],
  ls: ["--query", "-q", "--group", "--guarded", "--unguarded", "--expiring", "--json", "--help"],
  search: ["--group", "--guarded", "--unguarded", "--expiring", "--json", "--help"],
  groups: ["--json", "--help"],
  dupes: ["--json", "--help"],
  grants: ["--name", "--client", "--cwd", "--revoke", "--revoke-all", "--json", "--help"],
  meta: ["--purpose", "--group", "--expires", "--confirm", "--help"],
  get: ["--help"],
  dump: ["--format", "-f", "--out", "-o", "--force", "--help"],
  rm: ["--help"],
  mv: ["--help"],
  run: ["--shell", "--raw", "--help"],
  ui: ["--foreground", "-f", "--help"],
  log: ["-n", "--number", "--json", "--help"],
  keygen: ["--name", "--force", "--help"],
  export: ["--force", "--to", "--sign", "--help"],
  backup: ["--to", "--sign", "--dir", "--force", "--help"],
  import: ["--overwrite", "--key", "--verify", "--help"],
  lock: ["--hello", "--passphrase", "--hybrid", "--help"],
  unlock: ["--help"],
  migrate: ["--help"],
  recover: ["--help"],
  clients: ["--json", "--help"],
  setup: ["--client", "--all", "--dry-run", "--repair", "--help"],
  doctor: ["--json", "--help"],
  mcp: ["--help"],
  "serve-http": ["--host", "--port", "--token-file", "--client-header", "--allowed-hosts", "--help"],
  skill: ["--print", "--path", "--install", "--dry-run", "--help"],
  completion: ["pwsh", "bash", "zsh", "--help"],
  help: [...COMPLETION_COMMANDS],
};

function buildCompletionScript(shell: "pwsh" | "bash" | "zsh"): string {
  const commandsList = COMPLETION_COMMANDS.join(" ");
  if (shell === "pwsh") {
    const commandLiterals = COMPLETION_COMMANDS.map((c) => `'${c}'`).join(", ");
    const flagEntries = Object.entries(COMPLETION_FLAGS)
      .map(([cmd, flags]) => `    '${cmd}' = @(${flags.map((f) => `'${f}'`).join(", ")})`)
      .join("\n");
    return `# PowerShell tab completion for hushkey
# Add to your $PROFILE: hushkey completion pwsh | Out-String | Invoke-Expression
Register-ArgumentCompleter -Native -CommandName 'hushkey' -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)

  $commands = @(${commandLiterals})
  $flagsByCommand = @{
${flagEntries}
  }
  $enumValues = @{
    '--expires' = @(${EXPIRY_CHOICES.map((c) => `'${c}'`).join(", ")})
    '--shell' = @(${SHELLS.map((s) => `'${s}'`).join(", ")})
    '--format' = @('table', 'json', 'env')
    '-f' = @('table', 'json', 'env')
    '--install' = @(${SKILL_TARGET_IDS.map((t) => `'${t}'`).join(", ")}, 'all')
  }

  $elements = @($commandAst.CommandElements | ForEach-Object { $_.Extent.Text })
  $count = $elements.Count
  $hasTrailingSpace = [string]::IsNullOrEmpty($wordToComplete)

  if (($count -eq 1) -or ($count -eq 2 -and -not $hasTrailingSpace)) {
    $commands | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
      [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
    }
    return
  }

  $subcmd = $elements[1]
  $prev = if ($hasTrailingSpace) { $elements[$count - 1] } elseif ($count -ge 2) { $elements[$count - 2] } else { '' }

  if ($subcmd -eq 'dump' -and ($prev -eq '--format' -or $prev -eq '-f')) {
    $candidates = $enumValues['--format']
  } elseif ($prev -ne '-f' -and $enumValues.ContainsKey($prev)) {
    $candidates = $enumValues[$prev]
  } elseif ($flagsByCommand.ContainsKey($subcmd)) {
    $candidates = $flagsByCommand[$subcmd]
  } else {
    $candidates = @('--help')
  }

  $candidates | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
  }
}
`;
  }

  if (shell === "bash") {
    const cases = Object.entries(COMPLETION_FLAGS)
      .map(([cmd, flags]) => `    ${cmd})\n      COMPREPLY=( $(compgen -W "${flags.join(" ")}" -- "$cur") )\n      return 0\n      ;;`)
      .join("\n");
    return `# Bash tab completion for hushkey
# Add to ~/.bashrc: eval "$(hushkey completion bash)"
_hushkey_completions() {
  local cur prev cmd
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${commandsList}" -- "$cur") )
    return 0
  fi

  cmd="\${COMP_WORDS[1]}"

  case "$prev" in
    --expires)
      COMPREPLY=( $(compgen -W "${EXPIRY_CHOICES.join(" ")}" -- "$cur") )
      return 0
      ;;
    --shell)
      COMPREPLY=( $(compgen -W "${SHELLS.join(" ")}" -- "$cur") )
      return 0
      ;;
    --format|-f)
      if [[ "$cmd" == "dump" ]]; then
        COMPREPLY=( $(compgen -W "table json env" -- "$cur") )
        return 0
      fi
      ;;
    --install)
      COMPREPLY=( $(compgen -W "${SKILL_TARGET_IDS.join(" ")} all" -- "$cur") )
      return 0
      ;;
  esac

  case "$cmd" in
${cases}
  esac
}
complete -F _hushkey_completions hushkey
`;
  }

  const zshCases = Object.entries(COMPLETION_FLAGS)
    .map(([cmd, flags]) => `    ${cmd})\n      compadd -- ${flags.join(" ")}\n      return\n      ;;`)
    .join("\n");
  return `#compdef hushkey
# Zsh tab completion for hushkey
# Add to ~/.zshrc: eval "$(hushkey completion zsh)"
_hushkey() {
  local cmd prev
  if (( CURRENT == 2 )); then
    compadd -- ${commandsList}
    return
  fi

  cmd="$words[2]"
  prev="$words[CURRENT-1]"

  case "$prev" in
    --expires)
      compadd -- ${EXPIRY_CHOICES.join(" ")}
      return
      ;;
    --shell)
      compadd -- ${SHELLS.join(" ")}
      return
      ;;
    --format|-f)
      if [[ "$cmd" == "dump" ]]; then
        compadd -- table json env
        return
      fi
      ;;
    --install)
      compadd -- ${SKILL_TARGET_IDS.join(" ")} all
      return
      ;;
  esac

  case "$cmd" in
${zshCases}
  esac
}
if (( $+functions[compdef] )); then
  compdef _hushkey hushkey
fi
`;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const ownFlags = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
  if (command && (ownFlags.includes("-h") || ownFlags.includes("--help"))) {
    const usage = usageFor(command);
    if (usage) {
      console.log(usage);
      return 0;
    }
  }
  switch (command) {
    case "status":
      return runStatusCommand(rest);

    case "mcp": {
      const { startMcpServer } = await import("./mcp.js");
      await startMcpServer();
      return -1;
    }

    case "serve-http": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          host: { type: "string" },
          port: { type: "string" },
          "token-file": { type: "string" },
          "client-header": { type: "string" },
          "allowed-hosts": { type: "string" },
        },
      });
      if (positionals.length > 0) {
        throw new Error("Usage: hushkey serve-http [--host <addr>] [--port <num>] [--token-file <path>] [--client-header <name>] [--allowed-hosts <csv>]");
      }
      let port: number | undefined;
      if (values.port !== undefined) {
        const trimmed = values.port.trim();
        if (!trimmed || !/^\d+$/.test(trimmed)) {
          throw new Error(`Invalid --port "${values.port}": must be a whole number between 0 and 65535.`);
        }
        port = Number(trimmed);
      }
      const allowedHosts = values["allowed-hosts"]
        ? values["allowed-hosts"]
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean)
        : undefined;
      const { startHttpServer } = await import("./http-server.js");
      await startHttpServer({
        host: values.host,
        port,
        tokenFile: values["token-file"],
        clientHeader: values["client-header"],
        allowedHosts,
      });
      return -1;
    }

    case "set": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          purpose: { type: "string" },
          group: { type: "string" },
          hint: { type: "string" },
          // A value that deletes itself tomorrow should be something the caller asked for, not a default.
          expires: { type: "string", default: "never" },
          stdin: { type: "boolean" },
          "no-confirm": { type: "boolean" },
        },
      });
      if (values["no-confirm"] && !values.stdin) throw new Error("--no-confirm goes with --stdin; the window has its own switch.");
      if (positionals.length !== 1) throw new Error("Usage: hushkey set <NAME>");
      const name = normalizeName(positionals[0]!);
      const expires = EXPIRY_CHOICES.find((choice) => choice === values.expires);
      if (!expires) throw new Error(`--expires must be one of ${EXPIRY_CHOICES.join(", ")}`);
      const saveReason = cliUnlockReason(`解锁以保存 ${name}`, `Unlock to save ${name}`);
      if (values.stdin) {
        const value = await readStdin();
        if (!value.trim()) throw new Error("Nothing on stdin.");
        const existing = await getMeta(name);
        if (existing) {
          // No window has shown what is being replaced, so ask now.
          if (!went(await confirmOverwrite([existing], CLI, { turnsOffAsking: values["no-confirm"] }))) return 1;
        }
        const meta = await setSecret(name, value, {
          purpose: values.purpose,
          group: values.group,
          client: "hushkey",
          expiresAt: expiryToDate(expires),
          confirm: !values["no-confirm"],
          reason: saveReason,
        });
        record({ event: "store", secrets: [name], client: "hushkey CLI" });
        if (meta.duplicateOf) console.log(`Note: ${meta.duplicateOf.join(", ")} already holds the same value.`);
        console.log(`Stored ${meta.name}${meta.expiresAt ? `, expires ${relative(meta.expiresAt)}` : ""}.`);
        return 0;
      }
      let storedMeta: SecretMeta | undefined;
      const result = await promptForSecret({
        name,
        purpose: values.purpose ?? "",
        group: values.group,
        hint: values.hint,
        client: "hushkey",
        expires,
        replacing: Boolean(await getMeta(name)),
        onSubmit: async ({ value, expires: chosenExpires, confirm }, submitSignal) => {
          storedMeta = await setSecret(name, value, {
            purpose: values.purpose,
            group: values.group,
            client: "hushkey",
            expiresAt: expiryToDate(chosenExpires),
            confirm,
            signal: submitSignal,
            reason: saveReason,
          });
          record({ event: "store", secrets: [name], client: "hushkey CLI" });
        },
      });
      if (result.status !== "submitted") {
        console.error(result.status === "declined" ? "Declined." : result.status === "cancelled" ? "Cancelled." : "Timed out.");
        return 1;
      }
      const meta = storedMeta ?? (await getMeta(name))!;
      if (meta.duplicateOf) console.log(`Note: ${meta.duplicateOf.join(", ")} already holds the same value.`);
      console.log(`Stored ${meta.name}${meta.expiresAt ? `, expires ${relative(meta.expiresAt)}` : ""}.`);
      return 0;
    }

    case "ls":
    case "list": {
      const { values } = parseArgs({
        args: rest,
        options: {
          json: { type: "boolean" },
          group: { type: "string" },
          query: { type: "string", short: "q" },
          guarded: { type: "boolean" },
          unguarded: { type: "boolean" },
          expiring: { type: "boolean" },
        },
      });
      if (values.guarded && values.unguarded) {
        throw new Error("Pass either --guarded or --unguarded, not both.");
      }
      return renderSecretList({
        group: values.group,
        query: values.query,
        guarded: Boolean(values.guarded),
        unguarded: Boolean(values.unguarded),
        expiring: Boolean(values.expiring),
        json: Boolean(values.json),
      });
    }

    case "search": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          json: { type: "boolean" },
          group: { type: "string" },
          guarded: { type: "boolean" },
          unguarded: { type: "boolean" },
          expiring: { type: "boolean" },
        },
      });
      if (values.guarded && values.unguarded) {
        throw new Error("Pass either --guarded or --unguarded, not both.");
      }
      const query = positionals.join(" ").trim();
      if (!query) {
        throw new Error("Usage: hushkey search <query> [--group <label>] [--json]");
      }
      return renderSecretList({
        group: values.group,
        query,
        guarded: Boolean(values.guarded),
        unguarded: Boolean(values.unguarded),
        expiring: Boolean(values.expiring),
        json: Boolean(values.json),
      });
    }

    case "groups":
      return runGroupsCommand(rest);

    case "dupes": {
      const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
      const secrets = await listSecrets();
      const sets = computeDuplicateGroups(secrets);
      const missing = await missingFingerprints();
      if (values.json) {
        console.log(JSON.stringify({ duplicateGroups: sets, unfingerprinted: missing }, null, 2));
        return 0;
      }
      for (const set of sets) console.log(set.join(" = "));
      if (sets.length === 0) console.log("No two stored secrets hold the same value.");
      if (missing > 0) console.log(`${missing} secrets were stored before fingerprints existed and are not compared yet; \`hushkey migrate\` adds theirs (one unlock).`);
      return 0;
    }

    case "grants":
      return runGrantsCommand(rest);

    case "meta": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { purpose: { type: "string" }, group: { type: "string" }, expires: { type: "string" }, confirm: { type: "boolean" } },
      });
      if (positionals.length === 0) throw new Error("Usage: hushkey meta <NAME...> [--purpose <text>] [--group <label>] [--expires 1h|1d|7d|30d|never] [--confirm]");
      const names = [...new Set(positionals.map((raw) => normalizeName(raw)))];
      const expires = values.expires === undefined ? undefined : EXPIRY_CHOICES.find((choice) => choice === values.expires);
      if (values.expires !== undefined && !expires) throw new Error(`--expires must be one of ${EXPIRY_CHOICES.join(", ")}`);
      if (values.purpose === undefined && values.group === undefined && !expires && !values.confirm) {
        throw new Error("Nothing to change. Pass --purpose, --group, --expires or --confirm.");
      }
      // Turning the question off stays in the manager window, where the user is the one clicking.
      for (const name of names) {
        const { decision, changed } = await changeDetails(name, { purpose: values.purpose, group: values.group, expires, confirm: values.confirm ? true : undefined }, CLI);
        if (!went(decision)) return 1;
        console.log(changed.length > 0 ? `Updated ${name} (${changed.join(", ")}).` : `${name} already has these details.`);
      }
      return 0;
    }

    case "import-env": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          only: { type: "string" },
          group: { type: "string" },
          purpose: { type: "string" },
          expires: { type: "string", default: "never" },
          "no-confirm": { type: "boolean" },
          overwrite: { type: "boolean" },
          "dry-run": { type: "boolean" },
          json: { type: "boolean" },
        },
      });
      if (positionals.length !== 1) throw new Error("Usage: hushkey import-env <FILE|-> [--only A,B] [--group <label>] [--purpose <text>] [--expires ...] [--no-confirm] [--overwrite] [--dry-run] [--json]");
      const expires = EXPIRY_CHOICES.find((choice) => choice === values.expires);
      if (!expires) throw new Error(`--expires must be one of ${EXPIRY_CHOICES.join(", ")}`);
      const source = positionals[0] === "-" ? await readStdin() : readFileSync(resolve(positionals[0]!), "utf8");
      const only = values.only ? new Set(values.only.split(",").map((raw) => normalizeName(raw))) : undefined;
      const invalid: string[] = [];
      const byName = new Map<string, { name: string; value: string; purpose?: string }>();
      for (const item of parseEnvText(source)) {
        let name: string;
        try {
          name = normalizeName(item.name);
        } catch {
          invalid.push(item.name.slice(0, 64));
          continue;
        }
        if (only && !only.has(name)) continue;
        byName.set(name, { ...item, name });
      }
      const items = [...byName.values()];
      if (items.length === 0) throw new Error("Nothing to import: no NAME=VALUE entries matched.");
      const expiresAt = expiryToDate(expires);
      const batch = items.map((item) => ({
        name: item.name,
        value: item.value,
        purpose: item.purpose ?? values.purpose,
        group: values.group,
        client: "hushkey",
        expiresAt,
        confirm: !values["no-confirm"],
      }));
      const overwrite = Boolean(values.overwrite);
      const importReason = cliUnlockReason(
        `解锁以批量导入 (${batch.length === 1 ? batch[0]!.name : `${batch.length} 把密钥`})`,
        `Unlock to import ${batch.length === 1 ? batch[0]!.name : `${batch.length} secrets`}`,
      );
      // One process, one unlock: the dry run and the real write share it.
      const plan = await setSecrets(batch, { overwrite, dryRun: true, reason: importReason });
      if (!values.json) {
        const describe = (name: string) => (plan.added.includes(name) ? "add" : plan.replaced.includes(name) ? "replace" : "skip (exists; pass --overwrite)");
        table(
          ["NAME", values["dry-run"] ? "WOULD" : "ACTION", "SAME VALUE AS"],
          items.map((item) => [item.name, describe(item.name), plan.duplicates[item.name]?.join(",") ?? "-"]),
        );
        if (invalid.length > 0) console.log(`Left out ${invalid.length} entries whose names are not valid: ${invalid.join(", ")}`);
      }
      if (values["dry-run"]) {
        if (values.json) {
          console.log(
            JSON.stringify(
              {
                dryRun: true,
                added: plan.added,
                replaced: plan.replaced,
                skipped: plan.skipped,
                duplicates: plan.duplicates,
                invalid,
              },
              null,
              2,
            ),
          );
        }
        return 0;
      }
      if (plan.replaced.length > 0) {
        const stored = new Map((await listSecrets()).map((meta) => [meta.name, meta]));
        if (
          !went(
            await confirmOverwrite(
              plan.replaced.map((name) => ({ name, purpose: stored.get(name)?.purpose })),
              CLI,
              { turnsOffAsking: Boolean(values["no-confirm"]) },
            ),
          )
        ) {
          return 1;
        }
      }
      const done = await setSecrets(batch, {
        overwrite,
        ...(overwrite ? { allowedOverwrite: new Set(plan.replaced) } : {}),
        reason: importReason,
      });
      const names = [...done.added, ...done.replaced];
      if (names.length > 0) record({ event: "import", secrets: names, client: "hushkey CLI", detail: `import-env, ${done.added.length} new, ${done.replaced.length} replaced` });
      if (values.json) {
        console.log(
          JSON.stringify(
            {
              dryRun: false,
              added: done.added,
              replaced: done.replaced,
              skipped: done.skipped,
              duplicates: done.duplicates,
              invalid,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`Stored ${names.length} secrets (${done.added.length} new, ${done.replaced.length} replaced, ${done.skipped.length} skipped).`);
        const dupeEntries = Object.entries(done.duplicates);
        if (dupeEntries.length > 0) {
          console.log(`Duplicates detected: ${dupeEntries.map(([k, others]) => `${k}=${others.join(",")}`).join("; ")}.`);
        }
      }
      return 0;
    }

    case "recover": {
      if (rest.length > 0) throw new Error("Usage: hushkey recover");
      const { restored, keptAs } = await recoverVault();
      console.log(`Restored the previous copy of the vault (${restored} secrets).${keptAs ? ` The file it replaced is kept at ${keptAs}.` : ""}`);
      return 0;
    }

    case "get": {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true });
      if (positionals.length !== 1) throw new Error("Usage: hushkey get <NAME>");
      const name = normalizeName(positionals[0]!);
      const meta = await getMeta(name);
      if (!meta) throw new Error(`Not stored or expired: ${name}`);
      const decision = await promptForReveal({
        scope: "one",
        count: 1,
        secrets: [{ name, purpose: meta.purpose }],
        target: "stdout",
      });
      if (decision !== "approved") {
        console.error(decision === "timeout" ? "Timed out." : decision === "cancelled" ? "Cancelled." : "Declined.");
        return 1;
      }
      const value = await peekSecret(name, undefined, cliUnlockReason(`解锁以查看已批准密钥 (${name})`, `Unlock to reveal approved secret (${name})`));
      process.stdout.write(value.endsWith("\n") ? value : `${value}\n`);
      record({ event: "reveal", secrets: [name], client: "hushkey CLI", approval: "once" });
      return 0;
    }

    case "dump": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          format: { type: "string", short: "f", default: "table" },
          out: { type: "string", short: "o" },
          force: { type: "boolean" },
        },
      });
      if (positionals.length > 0) throw new Error("Usage: hushkey dump [--format table|json|env] [--out <FILE>] [--force]");
      const format = values.format ?? "table";
      if (format !== "table" && format !== "json" && format !== "env") {
        throw new Error("--format must be one of table, json, env");
      }
      const outFile = values.out ? resolve(values.out) : undefined;
      if (outFile) {
        prepareExportFile(outFile, Boolean(values.force));
      }
      const list = await listSecrets();
      if (list.length === 0) {
        console.log("No secrets stored.");
        return 0;
      }
      const decision = await promptForReveal({
        scope: "all",
        count: list.length,
        secrets: list.map((s) => ({ name: s.name, purpose: s.purpose })),
        target: outFile ?? "stdout",
      });
      if (decision !== "approved") {
        console.error(decision === "timeout" ? "Timed out." : decision === "cancelled" ? "Cancelled." : "Declined.");
        return 1;
      }
      const items = await dumpSecrets(
        undefined,
        cliUnlockReason(`解锁以导出已批准明文 (${list.length} 把密钥)`, `Unlock to dump approved secrets (${list.length})`),
      );
      if (items.length === 0) {
        console.log("No secrets stored.");
        return 0;
      }
      const output = formatDump(items, format);
      if (outFile) {
        writeFilePrivate(outFile, output);
        const noun = items.length === 1 ? "secret" : "secrets";
        console.log(`Wrote ${items.length} ${noun} in plaintext (${format}) to ${outFile}.`);
        console.log("Reminder: this file contains unencrypted secrets. Delete it after use.");
      } else {
        process.stdout.write(output);
      }
      record({ event: "reveal", secrets: items.map((i) => i.name), client: "hushkey CLI", approval: "once" });
      return 0;
    }

    case "rm":
    case "delete": {
      if (rest.length === 0) throw new Error("Usage: hushkey rm <NAME> [NAME...]");
      const { decision, deleted, missing } = await removeSecrets(rest, CLI);
      for (const name of missing) console.log(`${name} was not stored.`);
      if (!went(decision)) return 1;
      for (const name of deleted) console.log(`Deleted ${name}.`);
      return 0;
    }

    case "mv":
    case "rename": {
      if (rest.length !== 2) throw new Error("Usage: hushkey mv <NAME> <NEW_NAME>");
      const [from, to] = [normalizeName(rest[0]!), normalizeName(rest[1]!)];
      if (!went((await renameWithConsent(from, to, CLI)).decision)) return 1;
      console.log(`Renamed ${from} to ${to}.`);
      return 0;
    }

    case "run": {
      const split = rest.indexOf("--");
      if (split === -1 || split === rest.length - 1) throw new Error("Usage: hushkey run <NAME>[,...] -- <command...>");
      const { values, positionals } = parseArgs({
        args: rest.slice(0, split),
        allowPositionals: true,
        options: { shell: { type: "string" }, raw: { type: "boolean" } },
      });
      const shell = values.shell as Shell | undefined;
      if (shell && !SHELLS.includes(shell)) throw new Error(`--shell must be one of ${SHELLS.join(", ")}`);
      const secrets = positionals.flatMap((p) => p.split(",")).filter(Boolean);
      if (secrets.length === 0) throw new Error("Name at least one secret before --.");
      return runStreaming({ argv: rest.slice(split + 1), secrets, shell, raw: Boolean(values.raw) });
    }

    case "ui":
    case "manage": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          foreground: { type: "boolean", short: "f" },
          detach: { type: "boolean" },
        },
      });
      if (positionals.length > 0) throw new Error("Usage: hushkey ui [--foreground]");
      const cliPath = fileURLToPath(new URL("./cli.js", import.meta.url));
      if (values.foreground || (isSideVault() && !values.detach)) {
        await openControlCenter(cliPath);
        return 0;
      }
      const nativeExe = findNativeWindow();
      if (nativeExe) {
        spawn(nativeExe, ["--launch-ui", "--cli", cliPath], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        }).unref();
        return 0;
      }
      spawn(process.execPath, [HARDEN_FLAG, cliPath, "ui", "--foreground"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }).unref();
      return 0;
    }

    case "log":
    case "activity": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { json: { type: "boolean" }, number: { type: "string", short: "n", default: "20" } },
      });
      if (positionals.length > 1) throw new Error("Usage: hushkey log [NAME] [-n 20] [--json]");
      const limit = Number(values.number);
      if (!Number.isInteger(limit) || limit < 1) throw new Error("-n takes a positive whole number.");
      const entries = readActivity({ limit, name: positionals[0] ? normalizeName(positionals[0]) : undefined });
      if (values.json) {
        console.log(JSON.stringify(entries, null, 2));
        return 0;
      }
      if (entries.length === 0) {
        console.log("Nothing recorded yet.");
        return 0;
      }
      const brief = (command = "") => {
        const line = command.replace(/\s+/g, " ").trim();
        return line.length > 72 ? `${line.slice(0, 71)}…` : line;
      };
      table(
        ["WHEN", "EVENT", "SECRETS", "BY", "RESULT", "COMMAND"],
        entries.map((e) => [relative(e.at), e.event, e.secrets.join(e.event === "rename" ? " → " : ","), e.client ?? "-", describeOutcome(e) || "-", brief(e.command)]),
      );
      return 0;
    }

    case "clients":
      return runClientsCommand(rest);

    case "setup": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          client: { type: "string" },
          all: { type: "boolean" },
          "dry-run": { type: "boolean" },
          repair: { type: "boolean" },
        },
      });
      if (positionals.length > 0) throw new Error("Usage: hushkey setup [--client <name> | --all] [--dry-run] [--repair]");
      if (values.client && values.all) throw new Error("Pass either --client <name> or --all, not both.");
      const cliPath = fileURLToPath(new URL("./cli.js", import.meta.url));
      const summary = setupClients(cliPath, {
        client: values.client,
        all: Boolean(values.all),
        dryRun: Boolean(values["dry-run"]),
        repair: Boolean(values.repair),
      });
      if (summary.results.length === 0) {
        console.log("No supported agent config files found.");
        return 0;
      }
      const prefix = summary.dryRun ? "dry-run " : "";
      table(
        ["CLIENT", "ACTION", "PATH", "NOTE"],
        summary.results.map((r) => {
          const actionLabel = r.action === "registered" || r.action === "repaired" ? `${prefix}${r.action}` : r.action;
          const notes: string[] = [];
          if (r.detail) notes.push(r.detail);
          if (!summary.dryRun && r.backupPath) notes.push(`backup: ${r.backupPath}`);
          return [r.client, actionLabel, r.path, notes.join("; ")];
        }),
      );
      return summary.results.some((r) => r.action === "error") ? 1 : 0;
    }

    case "doctor": {
      const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
      return doctor({ json: Boolean(values.json) }) ? 0 : 1;
    }

    case "lock": {
      const { values } = parseArgs({
        args: rest,
        options: {
          hello: { type: "boolean" },
          passphrase: { type: "boolean" },
          hybrid: { type: "boolean" },
        },
      });
      const chosen = [values.hello, values.passphrase, values.hybrid].filter(Boolean).length;
      if (chosen > 1) throw new Error("Pass at most one of --hello, --passphrase, or --hybrid.");
      const currentMode = vaultLockMode();
      if (currentMode !== "none") {
        throw new Error(`The vault is already locked (${currentMode}). Run \`hushkey unlock\` first.`);
      }
      const minutes = process.env.HUSHKEY_HELLO_MINUTES ?? 15;

      if (values.passphrase) {
        console.log("Post-quantum passphrase lock protects the master key with Argon2id + HKDF-SHA-512 + AES-256-GCM.");
        console.log("If the passphrase is lost, a locked vault can only be restored from a backup (`hushkey export`).");
        const envPass = process.env.HUSHKEY_PASSPHRASE;
        if (envPass !== undefined) {
          await enablePassphraseLock(envPass);
        } else {
          const outcome = await promptForPassphrase({ mode: "lock", file: dataDir() }, async (passphrase) => {
            await enablePassphraseLock(passphrase);
            return true;
          });
          if (outcome.status !== "done") {
            console.error(outcome.status === "declined" ? "Cancelled." : "Timed out.");
            return 1;
          }
        }
        record({ event: "lock", secrets: [], client: "hushkey CLI", detail: "passphrase" });
        console.log(`Locked (passphrase). Using a secret now asks for your lock passphrase, at most once every ${minutes} minutes per agent session.`);
        console.log("Restart agent sessions that were already open: a hushkey server older than this lock cannot read the vault any more.");
        return 0;
      }

      if (values.hybrid) {
        console.log("Hybrid post-quantum lock combines Windows Hello with an Argon2id passphrase (HKDF-SHA-512 + AES-256-GCM).");
        console.log("Unlocking will require BOTH Windows Hello and the passphrase. Windows Hello will ask twice during setup.");
        console.log("If Hello is reset or the passphrase is lost, a locked vault can only be restored from a backup (`hushkey export`).");
        const envPass = process.env.HUSHKEY_PASSPHRASE;
        if (envPass !== undefined) {
          await enableHybridLock(envPass);
        } else {
          const outcome = await promptForPassphrase({ mode: "hybrid-lock" }, async (passphrase) => {
            await enableHybridLock(passphrase);
            return true;
          });
          if (outcome.status !== "done") {
            console.error(outcome.status === "declined" ? "Cancelled." : "Timed out.");
            return 1;
          }
        }
        record({ event: "lock", secrets: [], client: "hushkey CLI", detail: "hybrid" });
        console.log(`Locked (hybrid). Using a secret now requires Windows Hello + passphrase, at most once every ${minutes} minutes per agent session.`);
        console.log("Restart agent sessions that were already open: a hushkey server older than this lock cannot read the vault any more.");
        return 0;
      }

      console.log("Windows Hello will ask twice: once to create the key, once to check it works.");
      console.log("If Hello is ever reset on this device, a locked vault can only be restored from a backup (`hushkey export`).");
      await enableHelloLock();
      record({ event: "lock", secrets: [], client: "hushkey CLI", detail: "hello-v2" });
      console.log(`Locked (hello-v2, HKDF-SHA-512). Using a secret now takes Windows Hello, at most once every ${minutes} minutes per agent session.`);
      console.log("Note: Windows Hello uses classical RSA-2048; use `hushkey lock --hybrid` or `hushkey lock --passphrase` for post-quantum lock.");
      console.log("Restart agent sessions that were already open: a hushkey server older than this lock cannot read the vault any more.");
      return 0;
    }

    case "unlock": {
      if (rest.length > 0) throw new Error("Usage: hushkey unlock");
      const mode = vaultLockMode();
      if (mode === "none") throw new Error("The vault is not locked.");
      const unlockVaultReason = cliUnlockReason("解锁以关闭密钥库锁定", "Unlock to disable vault lock");
      if (mode === "passphrase" || mode === "hybrid") {
        const envPass = process.env.HUSHKEY_PASSPHRASE;
        if (envPass !== undefined) {
          await disableLock(envPass, unlockVaultReason);
        } else if (mode === "hybrid") {
          await disableLock(undefined, unlockVaultReason);
        } else {
          const outcome = await promptForPassphrase({ mode: "unlock", file: dataDir(), needsUnlock: false }, async (passphrase) => {
            try {
              await disableLock(passphrase, unlockVaultReason);
              return true;
            } catch (error) {
              if (error instanceof WrongPassphraseError || (error instanceof Error && /passphrase|decrypt|tag|wrong/i.test(error.message))) {
                throw new PageError("wrong");
              }
              throw error;
            }
          });
          if (outcome.status !== "done") {
            console.error(outcome.status === "declined" ? "Cancelled." : "Timed out.");
            return 1;
          }
        }
      } else {
        await disableLock(undefined, unlockVaultReason);
      }
      record({ event: "unlock", secrets: [], client: "hushkey CLI", detail: `was ${mode}; master key readable by any program of this user until locked again` });
      console.log(`Unlocked (${mode}). The master key is back in the credential store as before.`);
      return 0;
    }

    case "migrate": {
      if (rest.length > 0) throw new Error("Usage: hushkey migrate");
      const { upgraded, total, fingerprinted } = await migrateVault(cliUnlockReason("解锁以升级密钥库格式", "Unlock to migrate vault format"));
      const noun = total === 1 ? "secret" : "secrets";
      if (upgraded + fingerprinted > 0) record({ event: "migrate", secrets: [], client: "hushkey CLI", detail: `${upgraded} to v2, ${fingerprinted} fingerprinted` });
      if (fingerprinted > 0) console.log(`Fingerprinted ${fingerprinted} ${fingerprinted === 1 ? "secret" : "secrets"} so duplicates can be found without decrypting.`);
      if (upgraded === 0) {
        console.log(`Vault is already at v2 (${total} ${noun}, AES-256-GCM + HKDF-SHA-512).`);
      } else {
        console.log(`Upgraded ${upgraded} of ${total} ${noun} to vault v2 (per-entry HKDF-SHA-512 + AES-256-GCM).`);
      }
      return 0;
    }

    case "keygen": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          name: { type: "string", default: "hushkey-pqc" },
          force: { type: "boolean" },
        },
      });
      if (positionals.length > 1) throw new Error("Usage: hushkey keygen [DIR] [--name <prefix>] [--force]");
      const prefix = values.name!.trim();
      if (!prefix || /[\\/:*?"<>|]/.test(prefix) || prefix === "." || prefix === "..") {
        throw new Error(`Invalid --name prefix "${values.name}".`);
      }
      const dir = resolve(positionals[0] ?? ".");
      const pubFile = join(dir, `${prefix}.pub.json`);
      const keyFile = join(dir, `${prefix}.key.json`);
      if (!values.force) {
        if (existsSync(pubFile)) throw new Error(`${pubFile} already exists. Pass --force to overwrite it.`);
        if (existsSync(keyFile)) throw new Error(`${keyFile} already exists. Pass --force to overwrite it.`);
      }
      mkdirSync(dir, { recursive: true });
      const { publicBundle, privateBundle } = generatePqcKeypair();
      writeFileSync(pubFile, `${JSON.stringify(publicBundle, null, 2)}\n`, { mode: 0o644 });
      writeFilePrivate(keyFile, `${JSON.stringify(privateBundle, null, 2)}\n`);
      console.log("Generated CNSA 2.0 backup keypair (ML-KEM-1024 + ML-DSA-87).");
      console.log(`  fingerprint  ${publicBundle.fingerprint}`);
      console.log(`  public key   ${pubFile}`);
      console.log(`  private key  ${keyFile}`);
      console.log("Keep the private key offline in a safe place; anyone with it can decrypt backups sealed to this key.");
      return 0;
    }

    case "export": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          force: { type: "boolean" },
          to: { type: "string" },
          sign: { type: "string" },
        },
      });
      if (positionals.length > 1) throw new Error("Usage: hushkey export [FILE] [--force] [--to <PUBKEY_FILE>] [--sign <PRIVKEY_FILE>]");
      if (values.sign && !values.to) throw new Error("--sign requires --to <PUBKEY_FILE>.");
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const file = resolve(positionals[0] ?? `hushkey-backup-${stamp}.json`);
      return runExport(file, { force: Boolean(values.force), to: values.to, sign: values.sign });
    }

    case "backup": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          to: { type: "string" },
          sign: { type: "string" },
          dir: { type: "string" },
          force: { type: "boolean" },
        },
      });
      if (positionals.length > 0) throw new Error("Usage: hushkey backup [--to <PUBKEY>] [--sign <PRIVKEY>] [--dir <DIR>]");
      const to = values.to ?? findDefaultPqcPublicKey();
      if (values.sign && !to) {
        throw new Error(`--sign requires --to <PUBKEY_FILE> (or HUSHKEY_BACKUP_PUBKEY, ${join(dataDir(), "backup.pub.json")}, or ${join(dataDir(), "keys", "*.pub.json")}).`);
      }
      const sign = values.sign ?? (to ? process.env.HUSHKEY_BACKUP_SIGNKEY : undefined);
      const dir = resolve(values.dir ?? process.env.HUSHKEY_BACKUP_DIR ?? join(dataDir(), "backups"));
      const file = join(dir, `hushkey-backup-${formatBackupTimestamp()}.json`);
      return runExport(file, { force: Boolean(values.force), to, sign });
    }

    case "import": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          overwrite: { type: "boolean" },
          key: { type: "string" },
          verify: { type: "string" },
        },
      });
      if (positionals.length !== 1) throw new Error("Usage: hushkey import <FILE> [--overwrite] [--key <PRIVKEY_FILE>] [--verify <PUBKEY_FILE>]");
      const file = resolve(positionals[0]!);
      const content = readFileSync(file, "utf8");
      let info: ReturnType<typeof inspectBackup>;
      try {
        info = inspectBackup(content);
      } catch {
        throw new Error(`${file} is not a hushkey backup.`);
      }

      if (info.mode === "ml-kem-1024") {
        if (!values.key) {
          throw new Error("This backup is encrypted with ML-KEM-1024. Pass --key <PRIVKEY_FILE> to decrypt it.");
        }
        const privateBundle = readKeyBundle<PqcPrivateBundle>(values.key, "hushkey-pqc-private", "PQC private key");
        const verifySigner = values.verify ? readKeyBundle<PqcPublicBundle>(values.verify, "hushkey-pqc-public", "PQC public key") : undefined;
        let allowedOverwrite: Set<string> | undefined;
        if (values.overwrite) {
          const preview = await importVaultPqc(content, privateBundle, {
            overwrite: true,
            dryRun: true,
            ...(verifySigner ? { verifySigner } : {}),
          });
          if (preview.replaced.length > 0) {
            const stored = new Map((await listSecrets()).map((meta) => [meta.name, meta]));
            if (
              !went(
                await confirmOverwrite(
                  preview.replaced.map((name) => ({ name, purpose: stored.get(name)?.purpose })),
                  CLI,
                  { turnsOffAsking: Boolean(preview.turnsOffAsking) },
                ),
              )
            ) {
              return 1;
            }
            allowedOverwrite = new Set(preview.replaced);
          }
        }
        const result = await importVaultPqc(content, privateBundle, {
          overwrite: Boolean(values.overwrite),
          ...(allowedOverwrite ? { allowedOverwrite } : {}),
          ...(verifySigner ? { verifySigner } : {}),
          reason: cliUnlockReason("解锁以导入加密备份", "Unlock to import encrypted backup"),
        });
        const { added, replaced, skipped, invalid, verifiedSigner } = result;
        if (added.length + replaced.length > 0) record({ event: "import", secrets: [...added, ...replaced], client: "hushkey CLI" });
        console.log(`Imported ${added.length + replaced.length} secrets (${added.length} new, ${replaced.length} replaced, ${skipped.length} skipped).`);
        if (verifiedSigner) console.log(`Verified ML-DSA-87 signature from ${verifiedSigner}.`);
        if (invalid.length > 0) console.log(`Left out ${invalid.length} malformed entries: ${invalid.join(", ")}`);
        return 0;
      }

      if (values.key || values.verify) {
        throw new Error("This is a passphrase backup; --key and --verify apply only to ML-KEM-1024 backups.");
      }
      let passphraseForImport: string | undefined;
      let previewOverwrite: { replaced: string[]; turnsOffAsking?: boolean | undefined } | undefined;
      const outcome = await promptForPassphrase({ mode: "import", file }, async (passphrase) => {
        try {
          if (values.overwrite) {
            const preview = await importVault(content, passphrase, { overwrite: true, dryRun: true });
            passphraseForImport = passphrase;
            previewOverwrite = { replaced: preview.replaced, turnsOffAsking: preview.turnsOffAsking };
            return preview;
          }
          return await importVault(content, passphrase, {
            overwrite: false,
            reason: cliUnlockReason("解锁以导入加密备份", "Unlock to import encrypted backup"),
          });
        } catch (error) {
          if (error instanceof WrongPassphraseError) throw new PageError("wrong");
          throw error;
        }
      });
      if (outcome.status !== "done") {
        console.error(outcome.status === "declined" ? "Cancelled." : "Timed out.");
        return 1;
      }
      let finalResult = outcome.result;
      if (values.overwrite && passphraseForImport !== undefined) {
        let allowedOverwrite: Set<string> | undefined;
        if (previewOverwrite && previewOverwrite.replaced.length > 0) {
          const stored = new Map((await listSecrets()).map((meta) => [meta.name, meta]));
          if (
            !went(
              await confirmOverwrite(
                previewOverwrite.replaced.map((name) => ({ name, purpose: stored.get(name)?.purpose })),
                CLI,
                { turnsOffAsking: Boolean(previewOverwrite.turnsOffAsking) },
              ),
            )
          ) {
            return 1;
          }
          allowedOverwrite = new Set(previewOverwrite.replaced);
        }
        finalResult = await importVault(content, passphraseForImport, {
          overwrite: true,
          ...(allowedOverwrite ? { allowedOverwrite } : {}),
          reason: cliUnlockReason("解锁以导入加密备份", "Unlock to import encrypted backup"),
        });
      }
      const { added, replaced, skipped, invalid } = finalResult;
      if (added.length + replaced.length > 0) record({ event: "import", secrets: [...added, ...replaced], client: "hushkey CLI" });
      console.log(`Imported ${added.length + replaced.length} secrets (${added.length} new, ${replaced.length} replaced, ${skipped.length} skipped).`);
      if (invalid.length > 0) console.log(`Left out ${invalid.length} malformed entries: ${invalid.join(", ")}`);
      return 0;
    }

    case "skill":
      return runSkillCommand(rest);

    case "completion": {
      if (rest.length !== 1) throw new Error("Usage: hushkey completion <pwsh|bash|zsh>");
      const shell = rest[0]!.trim().toLowerCase();
      if (shell !== "pwsh" && shell !== "bash" && shell !== "zsh") {
        throw new Error(`Unsupported shell "${rest[0]}". Expected one of: pwsh, bash, zsh.`);
      }
      process.stdout.write(buildCompletionScript(shell));
      return 0;
    }

    case "-v":
    case "--version":
      console.log(VERSION);
      return 0;

    case "help": {
      if (rest.length === 0) {
        console.log(HELP);
        return 0;
      }
      if (rest.length === 1) {
        const usage = usageFor(rest[0]!);
        if (!usage) throw new Error(`Unknown command "${rest[0]}". Run hushkey help.`);
        console.log(usage);
        return 0;
      }
      throw new Error("Usage: hushkey help [command]");
    }

    case undefined:
    case "-h":
    case "--help":
      console.log(HELP);
      return 0;

    default:
      throw new Error(`Unknown command "${command}". Run hushkey help.`);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`hushkey: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
