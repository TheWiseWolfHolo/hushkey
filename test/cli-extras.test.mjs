import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.HUSHKEY_AUTO_ANSWER ??= "decline";

const ROOT = mkdtempSync(join(tmpdir(), "hushkey-cli-extras-"));
const HOME = join(ROOT, "home");
const BACKUP_DIR = join(ROOT, "backups");
mkdirSync(HOME, { recursive: true });
mkdirSync(BACKUP_DIR, { recursive: true });
process.env.HUSHKEY_HOME = HOME;
process.env.HUSHKEY_BACKUP_DIR = BACKUP_DIR;

const CLI = fileURLToPath(new URL("../dist/src/cli.js", import.meta.url));
const BUNDLED_SKILL = fileURLToPath(new URL("../skills/hushkey/SKILL.md", import.meta.url));

const vault = await import("../dist/src/vault.js");
const audit = await import("../dist/src/audit.js");
const { VERSION } = await import("../dist/src/version.js");

after(async () => {
  vault.relock();
  try {
    if (vault.vaultLocked()) {
      await vault.disableLock("cli-extras-passphrase-123").catch(() => {});
    }
    await vault.destroyVault();
  } catch {}
  rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function cli(args, options = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, ...(options.env ?? {}) },
    input: options.input,
    encoding: "utf8",
    timeout: 60_000,
  });
}

test("hushkey status --json and text output report complete zero-unlock overview", async () => {
  const workDir = join(ROOT, "status-cwd");
  mkdirSync(workDir, { recursive: true });

  await vault.setSecrets([
    { name: "CF_MAIN", value: "dup-secret-value-001", purpose: "Cloudflare main token", group: "cloudflare", expiresAt: null, confirm: true },
    { name: "CF_MIRROR", value: "dup-secret-value-001", purpose: "Cloudflare backup token", group: "cloudflare", expiresAt: vault.expiryToDate("1d"), confirm: false },
    { name: "GH_SHORT", value: "gh-secret-value-002", purpose: "GitHub temporary token", group: "github", expiresAt: vault.expiryToDate("1h"), confirm: true },
    { name: "LONG_LIVED", value: "long-secret-value-003", purpose: "30d token", expiresAt: vault.expiryToDate("30d"), confirm: true },
  ]);
  await vault.grantTemporaryAccess(["CF_MAIN", "GH_SHORT"], { client: "Claude Code", cwd: workDir }, 15 * 60_000);

  const staleFile = join(HOME, "vault.json.damaged-1700000000009");
  writeFileSync(staleFile, "{corrupt", "utf8");

  try {
    const jsonRes = cli(["status", "--json"]);
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const data = JSON.parse(jsonRes.stdout);

    assert.equal(data.version, VERSION);
    assert.equal(data.vaultVersion, 2);
    assert.equal(data.lockMode, "none");
    assert.equal(data.unlockedCached, false);
    assert.equal(data.needsInteractiveUnlock, false);
    assert.equal(data.secretCount, 4);
    assert.equal(data.v1Entries, 0);
    assert.equal(data.v2Entries, 4);
    assert.equal(data.unguardedCount, 1);
    assert.equal(data.unfingerprinted, 0);
    assert.equal(data.groupsCount, 2);
    assert.equal(data.duplicateGroupsCount, 1);
    assert.equal(data.expiringSoonCount, 2);
    assert.equal(data.activeGrantsCount, 2);
    assert.equal(data.latestBackupAt, null);
    assert.equal(data.changedSinceBackup, 4);
    assert.equal(data.staleCopiesCount, 1);
    assert.equal(data.httpService.reachable, false);
    assert.equal(data.httpService.skipped, true);

    const textRes = cli(["status"]);
    assert.equal(textRes.status, 0, textRes.stderr);
    assert.match(textRes.stdout, new RegExp(`^hushkey ${VERSION.replace(/\./g, "\\.")}`));
    assert.match(textRes.stdout, /4 total/);
    assert.match(textRes.stdout, /2 active/);
    assert.match(textRes.stdout, /skipped \(side vault\)/);

    // Verify status stays zero-unlock even when the vault is passphrase-locked with no passphrase provided.
    await vault.enablePassphraseLock("cli-extras-passphrase-123");
    try {
      const lockedRes = cli(["status", "--json"], { env: { HUSHKEY_PASSPHRASE: "" } });
      assert.equal(lockedRes.status, 0, lockedRes.stderr);
      const lockedData = JSON.parse(lockedRes.stdout);
      assert.equal(lockedData.lockMode, "passphrase");
      assert.equal(lockedData.unlockedCached, false);
      assert.equal(lockedData.needsInteractiveUnlock, true);
      assert.equal(lockedData.secretCount, 4);
    } finally {
      await vault.disableLock("cli-extras-passphrase-123");
    }
  } finally {
    rmSync(staleFile, { force: true });
  }
});

test("hushkey ls filters (--query, --group, --guarded, --unguarded, --expiring) and hushkey search", () => {
  const byQuery = cli(["ls", "--query", "cloudflare main", "--json"]);
  assert.equal(byQuery.status, 0, byQuery.stderr);
  const queryList = JSON.parse(byQuery.stdout);
  assert.equal(queryList[0].name, "CF_MAIN");

  const byShortQuery = cli(["ls", "-q", "github", "--json"]);
  assert.equal(byShortQuery.status, 0, byShortQuery.stderr);
  assert.deepEqual(JSON.parse(byShortQuery.stdout).map((s) => s.name), ["GH_SHORT"]);

  const guarded = cli(["ls", "--guarded", "--json"]);
  assert.equal(guarded.status, 0, guarded.stderr);
  assert.deepEqual(JSON.parse(guarded.stdout).map((s) => s.name), ["CF_MAIN", "GH_SHORT", "LONG_LIVED"]);

  const unguarded = cli(["ls", "--unguarded", "--json"]);
  assert.equal(unguarded.status, 0, unguarded.stderr);
  assert.deepEqual(JSON.parse(unguarded.stdout).map((s) => s.name), ["CF_MIRROR"]);

  const conflict = cli(["ls", "--guarded", "--unguarded"]);
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /either --guarded or --unguarded/i);

  const expiring = cli(["ls", "--expiring", "--json"]);
  assert.equal(expiring.status, 0, expiring.stderr);
  assert.deepEqual(
    JSON.parse(expiring.stdout).map((s) => s.name),
    ["GH_SHORT", "CF_MIRROR", "LONG_LIVED"],
    "--expiring must filter non-expiring secrets and sort soonest-first",
  );

  // Dedicated search shortcut (multi-word positional + --group + --json)
  const searchRes = cli(["search", "cloudflare", "backup", "--group", "cloudflare", "--json"]);
  assert.equal(searchRes.status, 0, searchRes.stderr);
  assert.deepEqual(JSON.parse(searchRes.stdout).map((s) => s.name), ["CF_MIRROR"]);

  const searchText = cli(["search", "github"]);
  assert.equal(searchText.status, 0, searchText.stderr);
  assert.match(searchText.stdout, /GH_SHORT/);

  const searchEmpty = cli(["search", "nonexistent-provider-xyz"]);
  assert.equal(searchEmpty.status, 0, searchEmpty.stderr);
  assert.match(searchEmpty.stdout, /No matching secrets\./);

  const searchNoArg = cli(["search"]);
  assert.equal(searchNoArg.status, 1);
  assert.match(searchNoArg.stderr, /Usage: hushkey search/);
});

test("hushkey groups --json and table output", () => {
  const jsonRes = cli(["groups", "--json"]);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  assert.deepEqual(JSON.parse(jsonRes.stdout), {
    groups: [
      { group: "cloudflare", count: 2 },
      { group: "github", count: 1 },
    ],
    ungrouped: 1,
  });

  const textRes = cli(["groups"]);
  assert.equal(textRes.status, 0, textRes.stderr);
  assert.match(textRes.stdout, /GROUP\s+SECRETS/);
  assert.match(textRes.stdout, /cloudflare\s+2/);
  assert.match(textRes.stdout, /github\s+1/);
  assert.match(textRes.stdout, /\(ungrouped\)\s+1/);
});

test("hushkey dupes --json and text output", () => {
  const jsonRes = cli(["dupes", "--json"]);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  assert.deepEqual(JSON.parse(jsonRes.stdout), {
    duplicateGroups: [["CF_MAIN", "CF_MIRROR"]],
    unfingerprinted: 0,
  });

  const textRes = cli(["dupes"]);
  assert.equal(textRes.status, 0, textRes.stderr);
  assert.match(textRes.stdout, /CF_MAIN = CF_MIRROR/);
});

test("hushkey grants lists, filters by --name, and revokes single or all grants with audit records", async () => {
  const listAll = cli(["grants", "--json"]);
  assert.equal(listAll.status, 0, listAll.stderr);
  const parsedAll = JSON.parse(listAll.stdout);
  assert.equal(parsedAll.total, 2);
  assert.deepEqual(parsedAll.grants.map((g) => g.secret).sort(), ["CF_MAIN", "GH_SHORT"]);

  const listText = cli(["grants"]);
  assert.equal(listText.status, 0, listText.stderr);
  assert.match(listText.stdout, /SECRET\s+CLIENT\s+EXPIRES\s+CWD/);
  assert.match(listText.stdout, /CF_MAIN\s+Claude Code/);

  const listOne = cli(["grants", "--name", "cf-main", "--json"]);
  assert.equal(listOne.status, 0, listOne.stderr);
  const parsedOne = JSON.parse(listOne.stdout);
  assert.equal(parsedOne.total, 1);
  assert.equal(parsedOne.grants[0].secret, "CF_MAIN");

  // Mutual exclusion checks
  assert.equal(cli(["grants", "--revoke", "CF_MAIN", "--revoke-all"]).status, 1);
  assert.equal(cli(["grants", "--name", "CF_MAIN", "--revoke", "CF_MAIN"]).status, 1);

  // Revoke a single secret's grants
  const revokeOne = cli(["grants", "--revoke", "cf-main", "--json"]);
  assert.equal(revokeOne.status, 0, revokeOne.stderr);
  assert.deepEqual(JSON.parse(revokeOne.stdout), { revoked: 1, secret: "CF_MAIN", secretsAffected: 1 });

  const afterOne = JSON.parse(cli(["grants", "--json"]).stdout);
  assert.equal(afterOne.total, 1);
  assert.equal(afterOne.grants[0].secret, "GH_SHORT");

  // Revoking again when none left reports 0 cleanly
  const revokeAgain = cli(["grants", "--revoke", "CF_MAIN", "--json"]);
  assert.equal(revokeAgain.status, 0, revokeAgain.stderr);
  assert.deepEqual(JSON.parse(revokeAgain.stdout), { revoked: 0, secret: "CF_MAIN", secretsAffected: 0 });

  // Revoke all remaining grants
  const revokeAll = cli(["grants", "--revoke-all", "--json"]);
  assert.equal(revokeAll.status, 0, revokeAll.stderr);
  assert.deepEqual(JSON.parse(revokeAll.stdout), { revoked: 1, secretsAffected: 1 });

  const afterAll = JSON.parse(cli(["grants", "--json"]).stdout);
  assert.equal(afterAll.total, 0);
  assert.deepEqual(afterAll.grants, []);

  // Verify audit log captured revocations
  const revokes = audit.readActivity({ event: "revoke", limit: 10 });
  assert.ok(revokes.some((e) => e.secrets.includes("CF_MAIN")));
  assert.ok(revokes.some((e) => e.secrets.includes("GH_SHORT")));
});

test("hushkey import-env --dry-run --json and real apply --json never leak secret values", async () => {
  const envFile = join(ROOT, "import-json.env");
  const secretValA = "super-sensitive-token-alpha-9911";
  const secretValDup = "dup-secret-value-001";
  const secretValSkip = "must-never-appear-in-stdout-7733";
  writeFileSync(
    envFile,
    [
      `JSON_IMP_A=${secretValA}`,
      `JSON_IMP_DUP=${secretValDup}`,
      `CF_MAIN=${secretValSkip}`,
      `_LEADING=ignored-secret-value-4422`,
    ].join("\n"),
    "utf8",
  );

  const dry = cli(["import-env", envFile, "--dry-run", "--json", "--group", "batch"]);
  assert.equal(dry.status, 0, dry.stderr);
  const dryRaw = dry.stdout + dry.stderr;
  for (const leak of [secretValA, secretValDup, secretValSkip, "ignored-secret-value-4422"]) {
    assert.ok(!dryRaw.includes(leak), `dry-run JSON must never expose secret value: ${leak}`);
  }
  const dryJson = JSON.parse(dry.stdout);
  assert.deepEqual(dryJson, {
    dryRun: true,
    added: ["JSON_IMP_A", "JSON_IMP_DUP"],
    replaced: [],
    skipped: ["CF_MAIN"],
    duplicates: { JSON_IMP_DUP: ["CF_MAIN", "CF_MIRROR"] },
    invalid: ["_LEADING"],
  });
  assert.equal(await vault.getMeta("JSON_IMP_A"), undefined, "dry-run must not write");

  const real = cli(["import-env", envFile, "--json", "--group", "batch"]);
  assert.equal(real.status, 0, real.stderr);
  const realRaw = real.stdout + real.stderr;
  for (const leak of [secretValA, secretValDup, secretValSkip, "ignored-secret-value-4422"]) {
    assert.ok(!realRaw.includes(leak), `real import JSON must never expose secret value: ${leak}`);
  }
  const realJson = JSON.parse(real.stdout);
  assert.deepEqual(realJson, {
    dryRun: false,
    added: ["JSON_IMP_A", "JSON_IMP_DUP"],
    replaced: [],
    skipped: ["CF_MAIN"],
    duplicates: { JSON_IMP_DUP: ["CF_MAIN", "CF_MIRROR"] },
    invalid: ["_LEADING"],
  });
  assert.equal(await vault.peekSecret("JSON_IMP_A"), secretValA);
});

test("hushkey clients --json and table output inspect isolated client configs", () => {
  const fakeHome = join(ROOT, "clients-home");
  const fakeAppData = join(ROOT, "clients-appdata");
  mkdirSync(join(fakeHome, ".codex"), { recursive: true });
  mkdirSync(join(fakeHome, ".gemini"), { recursive: true });
  mkdirSync(join(fakeHome, ".cursor"), { recursive: true });
  mkdirSync(fakeAppData, { recursive: true });

  writeFileSync(
    join(fakeHome, ".claude.json"),
    JSON.stringify({ mcpServers: { hushkey: { command: "node", args: ["--disable-sigusr1", CLI, "mcp"] } } }, null, 2),
    "utf8",
  );
  writeFileSync(
    join(fakeHome, ".codex", "config.toml"),
    `[mcp_servers.hushkey]\nurl = "http://127.0.0.1:18488/mcp"\n`,
    "utf8",
  );
  writeFileSync(
    join(fakeHome, ".gemini", "settings.json"),
    JSON.stringify({ mcpServers: { hushkey: { command: "node", args: [CLI, "mcp"] } } }, null, 2),
    "utf8",
  );
  writeFileSync(join(fakeHome, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {} }, null, 2), "utf8");

  const env = { USERPROFILE: fakeHome, HOME: fakeHome, APPDATA: fakeAppData };
  const jsonRes = cli(["clients", "--json"], { env });
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const list = JSON.parse(jsonRes.stdout);
  assert.ok(Array.isArray(list));
  const byClient = Object.fromEntries(list.map((c) => [c.client, c]));

  assert.equal(byClient["Claude Code"]?.state, "here");
  assert.equal(byClient["Claude Code"]?.transport, "stdio");
  assert.equal(byClient["Claude Code"]?.hardened, true);

  assert.equal(byClient["Codex"]?.state, "here");
  assert.equal(byClient["Codex"]?.transport, "http");
  assert.equal(byClient["Codex"]?.hardened, true);

  assert.equal(byClient["Gemini CLI"]?.state, "here");
  assert.equal(byClient["Gemini CLI"]?.transport, "stdio");
  assert.equal(byClient["Gemini CLI"]?.hardened, false);

  assert.equal(byClient["Cursor"]?.state, "absent");

  const textRes = cli(["clients"], { env });
  assert.equal(textRes.status, 0, textRes.stderr);
  assert.match(textRes.stdout, /CLIENT\s+STATE\s+TRANSPORT\s+HARDENED\s+PATH/);
  assert.match(textRes.stdout, /Claude Code\s+registered\s+stdio\s+yes/);
  assert.match(textRes.stdout, /Codex\s+registered\s+http\s+yes/);
  assert.match(textRes.stdout, /Gemini CLI\s+registered\s+stdio\s+no/);
  assert.match(textRes.stdout, /Cursor\s+absent\s+-\s+-/);
});

test("hushkey skill supports --path, --print, --install --dry-run, and real install via HUSHKEY_SKILL_HOME", () => {
  assert.equal(existsSync(BUNDLED_SKILL), true, "canonical skills/hushkey/SKILL.md must exist");
  const canonical = readFileSync(BUNDLED_SKILL, "utf8");

  // Verify bundled SKILL.md frontmatter and all 11 MCP tools
  assert.match(canonical, /^---\r?\nname:\s*hushkey\r?\n/);
  for (const tool of [
    "list_secrets",
    "request_secret",
    "request_secrets",
    "run_with_secrets",
    "update_secret",
    "delete_secret",
    "recent_activity",
    "vault_status",
    "list_grants",
    "revoke_grant",
    "lock_vault",
  ]) {
    assert.ok(canonical.includes(tool), `bundled SKILL.md must document MCP tool: ${tool}`);
  }

  // Default & --path
  const pathDefault = cli(["skill"]);
  assert.equal(pathDefault.status, 0, pathDefault.stderr);
  assert.ok(pathDefault.stdout.includes(BUNDLED_SKILL));
  assert.match(pathDefault.stdout, /\(exists\)/);

  const pathFlag = cli(["skill", "--path"]);
  assert.equal(pathFlag.status, 0, pathFlag.stderr);
  assert.equal(pathFlag.stdout, pathDefault.stdout);

  // --print matches canonical file verbatim
  const printed = cli(["skill", "--print"]);
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stdout, canonical);

  // --install all respects HUSHKEY_SKILL_HOME and only targets installed client bases
  const skillHome = join(ROOT, "skill-home");
  mkdirSync(join(skillHome, ".claude"), { recursive: true });
  mkdirSync(join(skillHome, ".codex"), { recursive: true });
  mkdirSync(join(skillHome, ".gemini", "antigravity-cli"), { recursive: true });
  const env = { HUSHKEY_SKILL_HOME: skillHome };

  const dryAll = cli(["skill", "--install", "all", "--dry-run"], { env });
  assert.equal(dryAll.status, 0, dryAll.stderr);
  assert.match(dryAll.stdout, /CLIENT\s+ACTION\s+PATH/);
  assert.match(dryAll.stdout, /Claude Code\s+would-install/);
  assert.match(dryAll.stdout, /Codex\s+would-install/);
  assert.match(dryAll.stdout, /Antigravity CLI\s+would-install/);
  assert.match(dryAll.stdout, /Gemini CLI\s+would-install/);
  assert.ok(!dryAll.stdout.includes("OpenCode"), "uninstalled OpenCode base must not be targeted by --install all");
  assert.equal(existsSync(join(skillHome, ".claude", "skills", "hushkey", "SKILL.md")), false, "dry-run must not write files");
  assert.equal(existsSync(join(skillHome, ".config", "opencode")), false, "must not create missing client base dirs");

  // Real install --install all
  const realAll = cli(["skill", "--install", "all"], { env });
  assert.equal(realAll.status, 0, realAll.stderr);
  assert.match(realAll.stdout, /Claude Code\s+installed/);
  assert.match(realAll.stdout, /Codex\s+installed/);
  assert.match(realAll.stdout, /Antigravity CLI\s+installed/);
  assert.match(realAll.stdout, /Gemini CLI\s+installed/);
  assert.equal(readFileSync(join(skillHome, ".claude", "skills", "hushkey", "SKILL.md"), "utf8"), canonical);
  assert.equal(readFileSync(join(skillHome, ".codex", "skills", "hushkey", "SKILL.md"), "utf8"), canonical);
  assert.equal(readFileSync(join(skillHome, ".gemini", "antigravity-cli", "skills", "hushkey", "SKILL.md"), "utf8"), canonical);
  assert.equal(readFileSync(join(skillHome, ".gemini", "skills", "hushkey", "SKILL.md"), "utf8"), canonical);
  assert.equal(existsSync(join(skillHome, ".config", "opencode")), false);

  // Re-running reports unchanged
  const secondAll = cli(["skill", "--install", "all"], { env });
  assert.equal(secondAll.status, 0, secondAll.stderr);
  assert.match(secondAll.stdout, /Claude Code\s+unchanged/);
  assert.match(secondAll.stdout, /Codex\s+unchanged/);

  // Explicitly named uninstalled target creates parent directories
  const explicitOpenCode = cli(["skill", "--install", "opencode"], { env });
  assert.equal(explicitOpenCode.status, 0, explicitOpenCode.stderr);
  assert.match(explicitOpenCode.stdout, /OpenCode\s+installed/);
  assert.equal(readFileSync(join(skillHome, ".config", "opencode", "skills", "hushkey", "SKILL.md"), "utf8"), canonical);

  // Invalid target and flag conflicts fail cleanly
  assert.equal(cli(["skill", "--install", "unknown-client"], { env }).status, 1);
  assert.equal(cli(["skill", "--print", "--path"]).status, 1);
  assert.equal(cli(["skill", "--dry-run"]).status, 1);
});

test("hushkey completion emits valid pwsh, bash, and zsh scripts", () => {
  const pwsh = cli(["completion", "pwsh"]);
  assert.equal(pwsh.status, 0, pwsh.stderr);
  assert.match(pwsh.stdout, /Register-ArgumentCompleter\s+-Native\s+-CommandName\s+'hushkey'/);
  for (const token of ["status", "search", "groups", "grants", "clients", "skill", "completion", "--revoke-all", "--expiring"]) {
    assert.ok(pwsh.stdout.includes(token), `pwsh completion missing ${token}`);
  }

  // On Windows, verify PowerShell parser accepts the generated script with zero syntax errors.
  if (process.platform === "win32") {
    const psExe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const parseCheck = spawnSync(
      existsSync(psExe) ? psExe : "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$code = [Console]::In.ReadToEnd(); $errors = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($code, [ref]$null, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }",
      ],
      { input: pwsh.stdout, encoding: "utf8", timeout: 15_000, windowsHide: true },
    );
    assert.equal(parseCheck.status, 0, `PowerShell syntax check failed: ${parseCheck.stderr}`);
  }

  const bash = cli(["completion", "bash"]);
  assert.equal(bash.status, 0, bash.stderr);
  assert.match(bash.stdout, /_hushkey_completions\(\)/);
  assert.match(bash.stdout, /complete\s+-F\s+_hushkey_completions\s+hushkey/);
  for (const token of ["status", "search", "groups", "grants", "clients", "skill", "completion"]) {
    assert.ok(bash.stdout.includes(token), `bash completion missing ${token}`);
  }

  const zsh = cli(["completion", "zsh"]);
  assert.equal(zsh.status, 0, zsh.stderr);
  assert.match(zsh.stdout, /^#compdef hushkey/);
  assert.match(zsh.stdout, /compdef _hushkey hushkey/);
  for (const token of ["status", "search", "groups", "grants", "clients", "skill", "completion"]) {
    assert.ok(zsh.stdout.includes(token), `zsh completion missing ${token}`);
  }

  assert.equal(cli(["completion", "fish"]).status, 1);
  assert.equal(cli(["completion"]).status, 1);
});

test("hushkey help <cmd> and <cmd> --help work for every new and existing subcommand", () => {
  const newCommands = ["status", "search", "groups", "grants", "clients", "skill", "completion", "help"];
  for (const cmd of newCommands) {
    const byFlag = cli([cmd, "--help"]);
    assert.equal(byFlag.status, 0, `${cmd} --help: ${byFlag.stderr}`);
    assert.match(byFlag.stdout, new RegExp(`^Usage\\n  hushkey ${cmd}\\b`), `${cmd} --help`);

    const byHelp = cli(["help", cmd]);
    assert.equal(byHelp.status, 0, `help ${cmd}: ${byHelp.stderr}`);
    assert.equal(byHelp.stdout, byFlag.stdout, `help ${cmd} should match ${cmd} --help`);
  }

  const helpRun = cli(["help", "run"]);
  assert.equal(helpRun.status, 0, helpRun.stderr);
  assert.match(helpRun.stdout, /Output is redacted/);

  // Alias resolution works via `help`
  const helpAlias = cli(["help", "list"]);
  assert.equal(helpAlias.status, 0, helpAlias.stderr);
  assert.match(helpAlias.stdout, /^Usage\n  hushkey ls\b/);

  // Full help with no arg
  const helpAll = cli(["help"]);
  assert.equal(helpAll.status, 0, helpAll.stderr);
  assert.match(helpAll.stdout, /hushkey status/);
  assert.match(helpAll.stdout, /hushkey skill/);
  assert.match(helpAll.stdout, /hushkey completion/);

  // Unknown command fails cleanly
  const unknown = cli(["help", "no-such-command"]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown command/);
});

test("v1.2.0: hushkey grants supports --client/--cwd filtering & scoped revoke, and hushkey meta supports multiple names", async () => {
  const dirA = join(ROOT, "grants-scope-a");
  const dirB = join(ROOT, "grants-scope-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  await vault.setSecrets([
    { name: "MULTI_A", value: "multi-val-a", expiresAt: null, confirm: true, group: "Team" },
    { name: "MULTI_B", value: "multi-val-b", expiresAt: null, confirm: true, group: "team" },
  ]);
  await vault.grantTemporaryAccess(["MULTI_A"], { client: "Claude Code", cwd: dirA }, 15 * 60_000);
  await vault.grantTemporaryAccess(["MULTI_A"], { client: "Codex", cwd: dirB }, 15 * 60_000);

  try {
    // Case-insensitive groups aggregation merges "Team" and "team"
    const grpRes = cli(["groups", "--json"]);
    assert.equal(grpRes.status, 0, grpRes.stderr);
    const grpData = JSON.parse(grpRes.stdout);
    const teamGroups = grpData.groups.filter((g) => g.group.toLowerCase() === "team");
    assert.equal(teamGroups.length, 1);
    assert.equal(teamGroups[0].count, 2);

    // Filter grants by --client and --cwd
    const filtered = cli(["grants", "--name", "MULTI_A", "--client", "codex", "--cwd", dirB, "--json"]);
    assert.equal(filtered.status, 0, filtered.stderr);
    const fData = JSON.parse(filtered.stdout);
    assert.equal(fData.total, 1);
    assert.equal(fData.grants[0].client, "Codex");

    // Scoped revoke removes only Codex@dirB, leaving Claude Code@dirA intact
    const revScoped = cli(["grants", "--revoke", "MULTI_A", "--client", "Codex", "--cwd", dirB, "--json"]);
    assert.equal(revScoped.status, 0, revScoped.stderr);
    assert.equal(JSON.parse(revScoped.stdout).revoked, 1);

    const remaining = JSON.parse(cli(["grants", "--name", "MULTI_A", "--json"]).stdout);
    assert.equal(remaining.total, 1);
    assert.equal(remaining.grants[0].client, "Claude Code");

    // Batch meta updates multiple secrets in one invocation
    const metaBatch = cli(["meta", "MULTI_A", "MULTI_B", "--group", "infra"]);
    assert.equal(metaBatch.status, 0, metaBatch.stderr);
    assert.equal((await vault.getMeta("MULTI_A")).group, "infra");
    assert.equal((await vault.getMeta("MULTI_B")).group, "infra");
  } finally {
    await vault.deleteSecrets(["MULTI_A", "MULTI_B"]);
  }
});
