import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Any yes/no confirmation a test did not plan for is declined instead of opening a window on the desktop.
process.env.HUSHKEY_AUTO_ANSWER ??= "decline";

const home = mkdtempSync(join(tmpdir(), "hushkey-mcp-"));
process.env.HUSHKEY_HOME = home;
process.env.HUSHKEY_BACKUP_DIR = join(home, "backups");
const vault = await import("../dist/src/vault.js");
await vault.setSecret("MCP_TEST", "mcp-secret-value-42", { purpose: "test", expiresAt: vault.expiryToDate("1h"), confirm: false });

const client = new Client({ name: "claude-code", version: "test" });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../dist/src/cli.js", import.meta.url)), "mcp"],
  env: { ...process.env, HUSHKEY_HOME: home, HUSHKEY_BACKUP_DIR: join(home, "backups"), HUSHKEY_AUTO_ANSWER: "approve" },
}));
const call = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  return { ...res, json: (() => { try { return JSON.parse(res.content[0].text); } catch { return res.content[0].text; } })() };
};

after(async () => {
  await client.close();
  await vault.destroyVault();
  rmSync(home, { recursive: true, force: true });
});

test("exposes the eleven tools and tightened instructions", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    [
      "delete_secret",
      "list_grants",
      "list_secrets",
      "lock_vault",
      "recent_activity",
      "request_secret",
      "request_secrets",
      "revoke_grant",
      "run_with_secrets",
      "update_secret",
      "vault_status",
    ],
  );
  const byName = new Map(tools.map((t) => [t.name, t]));
  assert.deepEqual(byName.get("vault_status")?.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  });
  assert.deepEqual(byName.get("list_grants")?.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  });
  assert.deepEqual(byName.get("revoke_grant")?.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(byName.get("lock_vault")?.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  const instructions = client.getInstructions();
  assert.match(instructions, /Never ask the user to paste a secret/);
  assert.match(instructions, /never invoke `hushkey run`/i);
  assert.match(instructions, /argv/);
  assert.match(instructions, /cwd/);
  assert.match(instructions, /vault_status/);
  assert.match(instructions, /list_grants/);
  assert.match(instructions, /revoke_grant/);
  assert.match(instructions, /lock_vault/);
});

test("lists names without values, returns shells, filters by names/query, and reports grantedForScope", async () => {
  const { json } = await call("list_secrets");
  assert.equal(json.secrets[0].name, "MCP_TEST");
  assert.ok(typeof json.defaultShell === "string" && json.defaultShell.length > 0);
  assert.ok(Array.isArray(json.availableShells) && json.availableShells.length > 0);
  assert.ok(!JSON.stringify(json).includes("mcp-secret-value"));

  await vault.setSecret("MCP_GUARDED", "guarded-mcp-val-99", { purpose: "deploy prod", expiresAt: null, confirm: true });
  try {
    const byName = await call("list_secrets", { names: ["mcp-guarded"] });
    assert.deepEqual(byName.json.secrets.map((s) => s.name), ["MCP_GUARDED"]);

    const byQuery = await call("list_secrets", { query: "deploy" });
    assert.deepEqual(byQuery.json.secrets.map((s) => s.name), ["MCP_GUARDED"]);

    const beforeGrant = await call("list_secrets", { names: ["MCP_GUARDED"], cwd: home });
    assert.equal(beforeGrant.json.secrets[0].grantedForScope, false);
    assert.deepEqual(beforeGrant.json.grantedForScope, []);

    await vault.grantTemporaryAccess(["MCP_GUARDED"], { client: "Claude Code", cwd: home }, 15 * 60_000);
    const afterGrant = await call("list_secrets", { names: ["MCP_GUARDED"], cwd: home });
    assert.equal(afterGrant.json.secrets[0].grantedForScope, true);
    assert.deepEqual(afterGrant.json.grantedForScope, ["MCP_GUARDED"]);
  } finally {
    await vault.deleteSecret("MCP_GUARDED");
  }
});

test("request_secret does not prompt for an existing name and supports optional group parameter", async () => {
  const { tools } = await client.listTools();
  const reqTool = tools.find((t) => t.name === "request_secret");
  assert.ok(reqTool?.inputSchema?.properties?.group, "request_secret schema must accept optional group");
  assert.equal(reqTool.inputSchema.properties.group.type, "string");

  const { json, isError } = await call("request_secret", { name: "mcp-test", purpose: "x", group: "cloudflare" });
  assert.ok(!isError, JSON.stringify(json));
  assert.equal(json.status, "already_stored");
});

test("run_with_secrets injects and redacts", async () => {
  const { json, isError } = await call("run_with_secrets", { command: "printf %s \"$MCP_TEST\" | wc -c; echo \"$MCP_TEST\"", secrets: ["MCP_TEST"], shell: "bash" });
  assert.ok(!isError, JSON.stringify(json));
  assert.equal(json.exitCode, 0);
  assert.match(json.stdout, /^\s*19\s*$/m, JSON.stringify(json));
  assert.match(json.stdout, /\[hushkey:MCP_TEST\]/);
  assert.ok(!json.stdout.includes("mcp-secret-value-42"));
});

test("run_with_secrets supports argv, stdin, env, dryRun, and validates XOR + blocked env", async () => {
  const both = await call("run_with_secrets", { command: "echo hi", argv: [process.execPath, "-v"], secrets: ["MCP_TEST"] });
  assert.equal(both.isError, true);
  assert.match(both.json, /not both/);

  const neither = await call("run_with_secrets", { secrets: ["MCP_TEST"] });
  assert.equal(neither.isError, true);
  assert.match(neither.json, /Provide either command or argv/);

  const blocked = await call("run_with_secrets", { argv: [process.execPath, "-v"], env: { NODE_OPTIONS: "--bad" }, secrets: ["MCP_TEST"] });
  assert.equal(blocked.isError, true);
  assert.match(blocked.json, /Refusing to inject/);

  const dry = await call("run_with_secrets", {
    argv: [process.execPath, "-e", "process.exit(99)"],
    secrets: ["MCP_TEST"],
    cwd: home,
    dryRun: true,
  });
  assert.ok(!dry.isError, JSON.stringify(dry.json));
  assert.deepEqual(dry.json, {
    dryRun: true,
    ready: true,
    needsApproval: false,
    guardedSecrets: [],
    shell: "direct",
    cwd: home,
  });

  const direct = await call("run_with_secrets", {
    argv: [process.execPath, "-"],
    stdin: "console.log(process.env.LABEL + '=' + process.env.MCP_TEST);",
    env: { LABEL: "cfg" },
    secrets: ["MCP_TEST"],
    cwd: home,
  });
  assert.ok(!direct.isError, JSON.stringify(direct.json));
  assert.equal(direct.json.exitCode, 0);
  assert.equal(direct.json.stdout.trim(), "cfg=[hushkey:MCP_TEST]");
  assert.ok(!direct.json.stdout.includes("mcp-secret-value-42"));
});

test("recent_activity returns sanitized entries without secret values", async () => {
  const { json, isError } = await call("recent_activity", { name: "mcp-test", limit: 5 });
  assert.ok(!isError, JSON.stringify(json));
  assert.ok(Array.isArray(json.activities) && json.activities.length >= 1);
  assert.ok(json.activities.length <= 5);
  assert.ok(json.activities.every((a) => a.secrets.includes("MCP_TEST")));
  assert.ok(!JSON.stringify(json).includes("mcp-secret-value-42"));
});

test("missing secrets are a clear error that names the next step", async () => {
  const { isError, json } = await call("run_with_secrets", { command: "echo", secrets: ["NOPE"] });
  assert.equal(isError, true);
  assert.match(json, /NOPE/);
  assert.match(json, /request_secret/);
});

test("reports progress while working, and a cancelled call stops its command", { skip: process.platform !== "win32" }, async () => {
  const marker = join(home, "late.txt");
  const beats = [];
  const controller = new AbortController();
  const pending = client.callTool(
    { name: "run_with_secrets", arguments: { command: `sleep 4; echo late > '${marker.replaceAll("\\", "/")}'`, secrets: ["MCP_TEST"], shell: "bash" } },
    undefined,
    { signal: controller.signal, onprogress: (progress) => beats.push(progress) },
  );
  await new Promise((resolve) => setTimeout(resolve, 1700));
  controller.abort();
  await assert.rejects(pending);
  assert.ok(beats.length >= 1, "a progress notification should arrive within the first seconds");
  assert.equal(beats[0].message, "Running command");
  await new Promise((resolve) => setTimeout(resolve, 3200));
  assert.equal(existsSync(marker), false, "the command kept running after the call was cancelled");
});

test("a file binding reaches the command as a path", { skip: process.platform !== "win32" }, async () => {
  const { json } = await call("run_with_secrets", { command: 'cat "$TOKEN_FILE"', secrets: ["TOKEN_FILE=@MCP_TEST"], shell: "bash" });
  assert.equal(json.exitCode, 0, JSON.stringify(json));
  assert.equal(json.stdout.trim(), "[hushkey:MCP_TEST]");
  assert.equal(typeof json.durationMs, "number");
});

test("list_secrets is short by default and carries group and duplicates; verbose adds the bookkeeping", async () => {
  await vault.setSecrets([
    { name: "GRP_A", value: "same-value-abcdef", purpose: "first", group: "cloudflare", expiresAt: null, confirm: true },
    { name: "GRP_B", value: "same-value-abcdef", purpose: "second", group: "cloudflare", expiresAt: null, confirm: false },
  ]);
  try {
    const brief = await call("list_secrets", { group: "Cloudflare" });
    assert.deepEqual(brief.json.secrets, [
      { name: "GRP_A", purpose: "first", group: "cloudflare", confirm: true, duplicateOf: ["GRP_B"] },
      { name: "GRP_B", purpose: "second", group: "cloudflare", confirm: false, duplicateOf: ["GRP_A"] },
    ]);
    assert.ok(!brief.content[0].text.includes(String.fromCharCode(10)), "compact JSON");
    const verbose = await call("list_secrets", { names: ["GRP_A"], verbose: true });
    assert.ok(verbose.json.secrets[0].createdAt && verbose.json.secrets[0].updatedAt);
    assert.equal((await call("list_secrets", { query: "cloudflare" })).json.secrets.length, 2, "query also matches the group");
  } finally {
    await vault.deleteSecret("GRP_A");
    await vault.deleteSecret("GRP_B");
  }
});

test("update_secret edits details and renames without touching the value", async () => {
  await vault.setSecret("EDIT_ME", "edit-value-123456", { purpose: "old", expiresAt: null, confirm: false });
  const edited = await call("update_secret", { name: "edit_me", purpose: "new purpose", group: "ops", confirm: true });
  assert.equal(edited.json.status, "updated");
  assert.equal(edited.json.purpose, "new purpose");
  assert.equal(edited.json.group, "ops");
  assert.equal(edited.json.confirm, true);
  const renamed = await call("update_secret", { name: "EDIT_ME", newName: "edited", expires: "7d" });
  assert.equal(renamed.json.name, "EDITED");
  assert.ok(renamed.json.expiresAt);
  assert.equal(await vault.peekSecret("EDITED"), "edit-value-123456");
  assert.equal(await vault.getMeta("EDIT_ME"), undefined);
  const log = (await call("recent_activity", { name: "EDITED", limit: 5 })).json.activities;
  assert.ok(log.some((entry) => entry.event === "rename"));
  assert.ok((await call("recent_activity", { name: "EDIT_ME", limit: 5 })).json.activities.some((entry) => entry.event === "update" && /purpose/.test(entry.detail)));
  assert.equal((await call("update_secret", { name: "NOPE", purpose: "x" })).isError, true);
  await vault.deleteSecret("EDITED");
});

test("update_secret pre-validates newName conflict and format before applying detail edits", async () => {
  await vault.setSecret("UPD_SRC", "src-value-123456", { purpose: "orig purpose", group: "orig", expiresAt: null, confirm: false });
  await vault.setSecret("UPD_TAKEN", "taken-value-654321", { purpose: "taken", expiresAt: null, confirm: false });
  try {
    // Conflicting newName must fail before mutating purpose/group.
    const conflict = await call("update_secret", {
      name: "UPD_SRC",
      purpose: "mutated purpose",
      group: "mutated",
      newName: "UPD_TAKEN",
    });
    assert.equal(conflict.isError, true);
    assert.match(conflict.json, /UPD_TAKEN already exists/);
    const afterConflict = await vault.getMeta("UPD_SRC");
    assert.equal(afterConflict.purpose, "orig purpose");
    assert.equal(afterConflict.group, "orig");

    // Invalid newName syntax must also fail before mutating purpose/group.
    const invalid = await call("update_secret", {
      name: "UPD_SRC",
      purpose: "mutated again",
      group: "mutated2",
      newName: "9INVALID",
    });
    assert.equal(invalid.isError, true);
    const afterInvalid = await vault.getMeta("UPD_SRC");
    assert.equal(afterInvalid.purpose, "orig purpose");
    assert.equal(afterInvalid.group, "orig");
  } finally {
    await vault.deleteSecret("UPD_SRC");
    await vault.deleteSecret("UPD_TAKEN");
  }
});

test("request_secrets leaves stored names alone without opening a window", async () => {
  const { json } = await call("request_secrets", { purpose: "pair", secrets: [{ name: "mcp_test" }, { name: "MCP_TEST" }] });
  assert.deepEqual(json, { status: "already_stored", already_stored: ["MCP_TEST"] });
});

test("vault_status reports counts, groups, duplicates, expiringSoon, grants, backups, and stale copies without leaking secrets or fingerprints", async () => {
  const dirB = join(home, "workspace-b");
  const staleCopy = join(home, "vault.json.bak");
  const backupDir = join(home, "backups");
  await vault.setSecrets([
    { name: "ST_DUP_A", value: "dup-secret-plaintext-777", purpose: "dup a", group: "cloudflare", expiresAt: vault.expiryToDate("30d"), confirm: true },
    { name: "ST_DUP_B", value: "dup-secret-plaintext-777", purpose: "dup b", group: "cloudflare", expiresAt: vault.expiryToDate("1d"), confirm: true },
    { name: "ST_AWS", value: "aws-secret-plaintext-888", purpose: "aws key", group: "aws", expiresAt: null, confirm: false },
  ]);
  await vault.grantTemporaryAccess(["ST_DUP_A"], { client: "Codex", cwd: home }, 20 * 60_000);
  await vault.grantTemporaryAccess(["ST_DUP_A"], { client: "Claude Code", cwd: dirB }, 10 * 60_000);
  writeFileSync(staleCopy, "{}", "utf8");

  try {
    const rawVault = JSON.parse(readFileSync(join(home, "vault.json"), "utf8"));
    const fingerprints = Object.values(rawVault.entries).map((e) => e.fp).filter(Boolean);
    assert.ok(fingerprints.length >= 3);

    const beforeBackup = await call("vault_status");
    assert.ok(!beforeBackup.isError, JSON.stringify(beforeBackup.json));
    const s = beforeBackup.json;
    const serialized = JSON.stringify(s);
    assert.ok(!serialized.includes("mcp-secret-value-42"));
    assert.ok(!serialized.includes("dup-secret-plaintext-777"));
    assert.ok(!serialized.includes("aws-secret-plaintext-888"));
    for (const fp of fingerprints) {
      assert.ok(!serialized.includes(fp), `vault_status must never expose fingerprint hash ${fp}`);
    }

    assert.equal(typeof s.version, "string");
    assert.equal(s.vaultVersion, 2);
    assert.equal(s.lockMode, "none");
    assert.equal(s.unlockedCached, false);
    assert.equal(s.needsInteractiveUnlock, false);
    assert.equal(s.secretCount, 4);
    assert.equal(s.v1Entries, 0);
    assert.equal(s.v2Entries, 4);
    assert.equal(s.unguardedCount, 2);
    assert.equal(s.unfingerprinted, 0);
    assert.deepEqual(s.groups, [
      { group: "aws", count: 1 },
      { group: "cloudflare", count: 2 },
    ]);
    assert.equal(s.ungroupedCount, 1);
    assert.deepEqual(s.duplicateGroups, [["ST_DUP_A", "ST_DUP_B"]]);
    assert.deepEqual(
      s.expiringSoon.map((item) => item.name),
      ["MCP_TEST", "ST_DUP_B"],
    );
    assert.equal(s.activeGrantsCount, 2);
    assert.equal(s.latestBackupAt, null);
    assert.equal(s.changedSinceBackup, 4);
    assert.equal(s.staleCopiesCount, 1);
    assert.equal(typeof s.cnsa2Ready, "boolean");
    assert.ok(typeof s.defaultShell === "string" && s.defaultShell.length > 0);
    assert.ok(Array.isArray(s.availableShells) && s.availableShells.length > 0);

    // After creating a fresh validated backup file, latestBackupAt is populated and changedSinceBackup drops to 0.
    await new Promise((resolve) => setTimeout(resolve, 25));
    mkdirSync(backupDir, { recursive: true });
    const exported = await vault.exportVault("mcp-status-backup-pass");
    writeFileSync(join(backupDir, "backup-latest.json"), exported.file, "utf8");
    const afterBackup = await call("vault_status");
    assert.ok(!afterBackup.isError, JSON.stringify(afterBackup.json));
    assert.equal(typeof afterBackup.json.latestBackupAt, "string");
    assert.equal(afterBackup.json.changedSinceBackup, 0);
  } finally {
    rmSync(staleCopy, { force: true });
    rmSync(backupDir, { recursive: true, force: true });
    await vault.deleteSecrets(["ST_DUP_A", "ST_DUP_B", "ST_AWS"]);
  }
});

test("list_grants and revoke_grant inspect, filter, and revoke temporary approvals with audit trail", async () => {
  const dirB = join(home, "sub-project");
  await vault.setSecrets([
    { name: "GR_ONE", value: "grant-secret-one-111", purpose: "grant one", expiresAt: null, confirm: true },
    { name: "GR_TWO", value: "grant-secret-two-222", purpose: "grant two", expiresAt: null, confirm: true },
  ]);
  await vault.grantTemporaryAccess(["GR_ONE"], { client: "Codex", cwd: home }, 30 * 60_000);
  await vault.grantTemporaryAccess(["GR_ONE"], { client: "Claude Code", cwd: dirB }, 10 * 60_000);
  await vault.grantTemporaryAccess(["GR_TWO"], { client: "Codex", cwd: dirB }, 20 * 60_000);

  try {
    // 1. Unfiltered list_grants sorted by soonest expiry ascending, zero plaintext.
    const allGrants = await call("list_grants");
    assert.ok(!allGrants.isError, JSON.stringify(allGrants.json));
    assert.equal(allGrants.json.total, 3);
    assert.deepEqual(
      allGrants.json.grants.map((g) => `${g.name}:${g.client}`),
      ["GR_ONE:Claude Code", "GR_TWO:Codex", "GR_ONE:Codex"],
    );
    for (const g of allGrants.json.grants) {
      assert.ok(typeof g.remainingSeconds === "number" && g.remainingSeconds > 0);
    }
    const allText = JSON.stringify(allGrants.json);
    assert.ok(!allText.includes("grant-secret-one-111"));
    assert.ok(!allText.includes("grant-secret-two-222"));

    // 2. Filter by name, client substring (case-insensitive), and cwd.
    const byName = await call("list_grants", { name: "gr-one" });
    assert.equal(byName.json.total, 2);
    assert.ok(byName.json.grants.every((g) => g.name === "GR_ONE"));

    const byClient = await call("list_grants", { client: "DEX" });
    assert.equal(byClient.json.total, 2);
    assert.ok(byClient.json.grants.every((g) => g.client === "Codex"));

    const byCwd = await call("list_grants", { cwd: dirB });
    assert.equal(byCwd.json.total, 2);
    assert.ok(byCwd.json.grants.every((g) => g.cwd === vault.normalizeScopeCwd(dirB)));

    // 3. Validation errors on revoke_grant.
    assert.equal((await call("revoke_grant", {})).isError, true);
    assert.equal((await call("revoke_grant", { name: "GR_ONE", all: true })).isError, true);
    assert.equal((await call("revoke_grant", { all: true, client: "Codex" })).isError, true);

    // 4. Scoped revocation (name + client + cwd) removes only that matching grant.
    const scoped = await call("revoke_grant", { name: "gr-one", client: "claude-code", cwd: dirB });
    assert.ok(!scoped.isError, JSON.stringify(scoped.json));
    assert.deepEqual(scoped.json, { status: "revoked", revokedCount: 1, name: "GR_ONE" });
    assert.equal((await call("list_grants")).json.total, 2);

    // Idempotent repeat returns revokedCount: 0.
    const scopedAgain = await call("revoke_grant", { name: "GR_ONE", client: "Claude Code", cwd: dirB });
    assert.ok(!scopedAgain.isError);
    assert.deepEqual(scopedAgain.json, { status: "revoked", revokedCount: 0, name: "GR_ONE" });

    // Audit entry recorded for GR_ONE.
    const actOne = await call("recent_activity", { name: "GR_ONE", limit: 5 });
    assert.ok(actOne.json.activities.some((entry) => entry.event === "revoke"));

    // 5. Revoke by cwd-only filter on one secret removes only grants matching that cwd.
    await vault.grantTemporaryAccess(["GR_ONE"], { client: "Claude Code", cwd: dirB }, 15 * 60_000);
    const byCwdOnly = await call("revoke_grant", { name: "GR_ONE", cwd: dirB });
    assert.ok(!byCwdOnly.isError, JSON.stringify(byCwdOnly.json));
    assert.deepEqual(byCwdOnly.json, { status: "revoked", revokedCount: 1, name: "GR_ONE" });
    assert.equal((await call("list_grants", { name: "GR_ONE" })).json.total, 1);

    // 6. Revoke all remaining grants on one secret by name (multiple scopes at once).
    await vault.grantTemporaryAccess(["GR_ONE"], { client: "Claude Code", cwd: home }, 15 * 60_000);
    assert.equal((await call("list_grants", { name: "GR_ONE" })).json.total, 2);
    const bySecret = await call("revoke_grant", { name: "GR_ONE" });
    assert.ok(!bySecret.isError, JSON.stringify(bySecret.json));
    assert.deepEqual(bySecret.json, { status: "revoked", revokedCount: 2, name: "GR_ONE" });
    assert.equal((await call("list_grants")).json.total, 1);

    // 7. Revoke all grants across all secrets.
    const revokeAll = await call("revoke_grant", { all: true });
    assert.ok(!revokeAll.isError, JSON.stringify(revokeAll.json));
    assert.deepEqual(revokeAll.json, { status: "revoked", revokedCount: 1, all: true });
    assert.equal((await call("list_grants")).json.total, 0);

    const revokeAllAgain = await call("revoke_grant", { all: true });
    assert.ok(!revokeAllAgain.isError);
    assert.deepEqual(revokeAllAgain.json, { status: "revoked", revokedCount: 0, all: true });

    const actTwo = await call("recent_activity", { name: "GR_TWO", limit: 5 });
    assert.ok(actTwo.json.activities.some((entry) => entry.event === "revoke"));
  } finally {
    await vault.deleteSecrets(["GR_ONE", "GR_TWO"]);
  }
});

test("vault_status is zero-unlock and lock_vault wipes cached master key on a passphrase-locked vault", async () => {
  const lockHome = mkdtempSync(join(tmpdir(), "hushkey-mcp-lock-"));
  const passphrase = "test-lock-passphrase-2026";
  let lockClient;
  try {
    process.env.HUSHKEY_HOME = lockHome;
    await vault.setSecret("LOCK_TEST", "lock-secret-plaintext-999", {
      purpose: "relock verification",
      expiresAt: null,
      confirm: false,
    });
    await vault.enablePassphraseLock(passphrase);
    vault.relock();
    process.env.HUSHKEY_HOME = home;

    lockClient = new Client({ name: "claude-code", version: "test" });
    await lockClient.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("../dist/src/cli.js", import.meta.url)), "mcp"],
        env: { ...process.env, HUSHKEY_HOME: lockHome, HUSHKEY_PASSPHRASE: passphrase, HUSHKEY_AUTO_ANSWER: "decline" },
      }),
    );
    const callLocked = async (name, args = {}) => {
      const res = await lockClient.callTool({ name, arguments: args });
      return {
        ...res,
        json: (() => {
          try {
            return JSON.parse(res.content[0].text);
          } catch {
            return res.content[0].text;
          }
        })(),
      };
    };

    // Before any decrypting call, vault_status must stay zero-unlock even with HUSHKEY_PASSPHRASE in env.
    const before = await callLocked("vault_status");
    assert.ok(!before.isError, JSON.stringify(before.json));
    assert.equal(before.json.lockMode, "passphrase");
    assert.equal(before.json.unlockedCached, false);
    assert.equal(before.json.needsInteractiveUnlock, true);
    assert.equal(before.json.secretCount, 1);
    assert.ok(!JSON.stringify(before.json).includes("lock-secret-plaintext-999"));

    // Decrypting via run_with_secrets unlocks and caches the master key in memory.
    const run = await callLocked("run_with_secrets", {
      argv: [process.execPath, "-e", "console.log(process.env.LOCK_TEST)"],
      secrets: ["LOCK_TEST"],
      cwd: lockHome,
    });
    assert.ok(!run.isError, JSON.stringify(run.json));
    assert.equal(run.json.exitCode, 0);
    assert.equal(run.json.stdout.trim(), "[hushkey:LOCK_TEST]");

    const afterUnlock = await callLocked("vault_status");
    assert.equal(afterUnlock.json.lockMode, "passphrase");
    assert.equal(afterUnlock.json.unlockedCached, true);
    assert.equal(afterUnlock.json.needsInteractiveUnlock, false);

    // lock_vault immediately wipes the cached master key and reports hadCachedKey: true.
    const locked = await callLocked("lock_vault");
    assert.ok(!locked.isError, JSON.stringify(locked.json));
    assert.deepEqual(locked.json, { status: "locked", lockMode: "passphrase", hadCachedKey: true });

    const afterRelock = await callLocked("vault_status");
    assert.equal(afterRelock.json.unlockedCached, false);
    assert.equal(afterRelock.json.needsInteractiveUnlock, true);

    // Second lock_vault is idempotent with hadCachedKey: false.
    const lockedAgain = await callLocked("lock_vault");
    assert.ok(!lockedAgain.isError, JSON.stringify(lockedAgain.json));
    assert.deepEqual(lockedAgain.json, { status: "locked", lockMode: "passphrase", hadCachedKey: false });

    // Audit log recorded the lock event cleanly with zero plaintext.
    const activity = await callLocked("recent_activity", { limit: 10 });
    assert.ok(activity.json.activities.some((entry) => entry.event === "lock"));
    assert.ok(!JSON.stringify(activity.json).includes("lock-secret-plaintext-999"));
  } finally {
    if (lockClient) await lockClient.close().catch(() => {});
    process.env.HUSHKEY_HOME = lockHome;
    try {
      await vault.destroyVault();
    } finally {
      process.env.HUSHKEY_HOME = home;
      rmSync(lockHome, { recursive: true, force: true });
    }
  }
});

test("delete_secret removes it", async () => {
  assert.equal((await call("delete_secret", { name: "MCP_TEST" })).json.deleted, true);
  assert.deepEqual((await call("list_secrets")).json.secrets, []);
});
