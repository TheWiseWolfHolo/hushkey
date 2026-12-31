import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// Any yes/no confirmation a test did not plan for is declined instead of opening a window on the desktop.
process.env.HUSHKEY_AUTO_ANSWER ??= "decline";

const CLI_ENTRY = fileURLToPath(new URL("../dist/src/cli.js", import.meta.url));
const TEST_ROOT = mkdtempSync(join(tmpdir(), "hushkey-clients-"));
const TEST_HOME = join(TEST_ROOT, "hushkey-home");
process.env.HUSHKEY_HOME = TEST_HOME;

const {
  formatClientName,
  resolveClientName,
  inspectClientConfigText,
  findClientConfigs,
  setupClients,
  defaultClientCandidates,
} = await import("../dist/src/clients.js");
const { doctor, collectDoctorReport, isOpenSsl35Plus } = await import("../dist/src/doctor.js");
const { VERSION } = await import("../dist/src/version.js");
const vault = await import("../dist/src/vault.js");

after(async () => {
  try {
    await vault.destroyVault();
  } catch {}
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

test("recognizes DeepSeek Harness and Mistral Vibe families", () => {
  assert.equal(formatClientName("dsh"), "DeepSeek Harness");
  assert.equal(formatClientName("dsh-mcp-client"), "DeepSeek Harness");
  assert.equal(formatClientName("vibe"), "Mistral Vibe");
  assert.equal(formatClientName("mistral-vibe"), "Mistral Vibe");
  assert.equal(formatClientName("mistral_vibe_cli"), "Mistral Vibe");

  assert.equal(resolveClientName("rmcp", "dsh.exe"), "DeepSeek Harness");
  assert.equal(resolveClientName("mcp", "vibe.exe"), "Mistral Vibe");
});

test("defaultClientCandidates covers expanded client set", () => {
  const fakeHome = join(TEST_ROOT, "fake-home");
  const fakeAppData = join(TEST_ROOT, "fake-appdata");
  const names = new Set(defaultClientCandidates({ homeDir: fakeHome, appDataDir: fakeAppData }).map((c) => c.client));
  for (const expected of [
    "Claude Code",
    "Claude Desktop",
    "Cline",
    "Zed",
    "Qwen Code",
    "OpenCode",
    "Codex",
    "Grok",
    "Gemini CLI",
    "Antigravity",
    "Antigravity CLI",
    "Devin",
  ]) {
    assert.ok(names.has(expected), `missing candidate: ${expected}`);
  }
});

test("structural JSON inspection avoids false positives on comments, disabled entries, and recognizes global shim", () => {
  const cli = "C:/Users/Alice/AppData/Local/Programs/Hushkey/dist/src/cli.js";

  // Direct node invocation with backslashes & mixed case -> here
  assert.equal(
    inspectClientConfigText(
      "json-mcpServers",
      JSON.stringify({
        mcpServers: {
          hushkey: { command: "node", args: ["c:\\users\\alice\\appdata\\local\\programs\\hushkey\\dist\\src\\cli.js", "mcp"] },
        },
      }),
      cli,
    ),
    "here",
  );

  // Global hushkey shim -> here
  assert.equal(
    inspectClientConfigText(
      "json-mcpServers",
      JSON.stringify({
        mcpServers: {
          hushkey: { command: "hushkey", args: ["mcp"] },
        },
      }),
      cli,
    ),
    "here",
  );

  // Different path -> elsewhere
  assert.equal(
    inspectClientConfigText(
      "json-mcpServers",
      JSON.stringify({
        mcpServers: {
          hushkey: { command: "node", args: ["C:/old/hushkey/dist/src/cli.js", "mcp"] },
        },
      }),
      cli,
    ),
    "elsewhere",
  );

  // Disabled entry -> absent
  assert.equal(
    inspectClientConfigText(
      "json-mcpServers",
      JSON.stringify({
        mcpServers: {
          hushkey: { command: "node", args: [cli, "mcp"], disabled: true },
        },
      }),
      cli,
    ),
    "absent",
  );
  assert.equal(
    inspectClientConfigText(
      "json-mcpServers",
      JSON.stringify({
        mcpServers: {
          hushkey: { command: "node", args: [cli, "mcp"], enabled: false },
        },
      }),
      cli,
    ),
    "absent",
  );

  // Mention only inside JSONC comment or unrelated field -> absent
  assert.equal(
    inspectClientConfigText(
      "json-mcpServers",
      `{
        // "hushkey": { "command": "node", "args": ["${cli}", "mcp"] }
        "notes": "remember to install hushkey",
        "mcpServers": {
          "other": { "command": "node", "args": ["other.js"] }
        }
      }`,
      cli,
    ),
    "absent",
  );
});

test("structural OpenCode and Zed JSON inspection", () => {
  const cli = "C:/Users/Alice/AppData/Local/Programs/Hushkey/dist/src/cli.js";

  // OpenCode here
  assert.equal(
    inspectClientConfigText(
      "json-opencode",
      JSON.stringify({
        model: "gpt-5",
        mcp: {
          hushkey: { type: "local", command: ["node", cli, "mcp"], enabled: true },
        },
      }),
      cli,
    ),
    "here",
  );

  // OpenCode global shim -> here
  assert.equal(
    inspectClientConfigText(
      "json-opencode",
      JSON.stringify({
        mcp: {
          hushkey: { type: "local", command: ["hushkey", "mcp"], enabled: true },
        },
      }),
      cli,
    ),
    "here",
  );

  // OpenCode disabled -> absent
  assert.equal(
    inspectClientConfigText(
      "json-opencode",
      JSON.stringify({
        mcp: {
          hushkey: { type: "local", command: ["node", cli, "mcp"], enabled: false },
        },
      }),
      cli,
    ),
    "absent",
  );

  // OpenCode drifted -> elsewhere
  assert.equal(
    inspectClientConfigText(
      "json-opencode",
      JSON.stringify({
        mcp: {
          hushkey: { type: "local", command: ["node", "C:/stale/cli.js", "mcp"], enabled: true },
        },
      }),
      cli,
    ),
    "elsewhere",
  );

  // Zed JSONC here
  assert.equal(
    inspectClientConfigText(
      "json-zed",
      `{
        // Zed user settings
        "theme": "One Dark",
        "context_servers": {
          "hushkey": {
            "command": { "path": "node", "args": ["${cli}", "mcp"] },
          },
        },
      }`,
      cli,
    ),
    "here",
  );
});

test("section-aware TOML inspection for Codex and Grok", () => {
  const cli = "C:/Users/Alice/AppData/Local/Programs/Hushkey/dist/src/cli.js";

  const hereToml = `
model = "o3"

[mcp_servers.hushkey]
command = "node"
args = [
  "${cli}",
  "mcp",
]
tool_timeout_sec = 600
`;
  assert.equal(inspectClientConfigText("toml-mcpServers", hereToml, cli), "here");

  const shimToml = `
[mcp_servers."hushkey"]
command = 'hushkey'
args = ['mcp']
`;
  assert.equal(inspectClientConfigText("toml-mcpServers", shimToml, cli), "here");

  const commentedToml = `
# [mcp_servers.hushkey]
# command = "node"
# args = ["${cli}", "mcp"]

[mcp_servers.other]
command = "node"
args = ["other-hushkey-helper.js"]
`;
  assert.equal(inspectClientConfigText("toml-mcpServers", commentedToml, cli), "absent");

  const disabledToml = `
[mcp_servers.hushkey]
command = "node"
args = ["${cli}", "mcp"]
enabled = false
`;
  assert.equal(inspectClientConfigText("toml-mcpServers", disabledToml, cli), "absent");

  const driftedToml = `
[mcp_servers.hushkey]
command = "node"
args = ["C:/old/dist/src/cli.js", "mcp"]
tool_timeout_sec = 600
`;
  assert.equal(inspectClientConfigText("toml-mcpServers", driftedToml, cli), "elsewhere");
});

test("setupClients supports dry-run, register, repair, backup creation, and key preservation", () => {
  const dir = mkdtempSync(join(TEST_ROOT, "setup-"));
  const cli = "C:/Users/Alice/AppData/Local/Programs/Hushkey/dist/src/cli.js";

  const stdPath = join(dir, "claude.json");
  const openCodePath = join(dir, "opencode.json");
  const codexPath = join(dir, "config.toml");
  const driftedJsonPath = join(dir, "gemini.json");

  const origStd = JSON.stringify({ theme: "dark", mcpServers: { existing: { command: "uvx", args: ["foo"] } } }, null, 2);
  const origOpenCode = JSON.stringify({ model: "claude", provider: { x: 1 }, mcp: { other: { type: "local", command: ["echo"] } } }, null, 2);
  const origCodex = `model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "npx"\nargs = ["-y", "other"]\n`;
  const origDrifted = JSON.stringify({ keep: true, mcpServers: { hushkey: { command: "node", args: ["C:/old/cli.js", "mcp"] } } }, null, 2);

  writeFileSync(stdPath, origStd, "utf8");
  writeFileSync(openCodePath, origOpenCode, "utf8");
  writeFileSync(codexPath, origCodex, "utf8");
  writeFileSync(driftedJsonPath, origDrifted, "utf8");

  const candidates = [
    { client: "Claude Code", path: stdPath, format: "json-mcpServers" },
    { client: "OpenCode", path: openCodePath, format: "json-opencode" },
    { client: "Codex", path: codexPath, format: "toml-mcpServers" },
    { client: "Gemini CLI", path: driftedJsonPath, format: "json-mcpServers" },
  ];

  // 1. Dry-run must NOT modify files or create .bak files
  const dry = setupClients(cli, { candidates, all: true, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.results.find((r) => r.client === "Claude Code")?.action, "registered");
  assert.equal(dry.results.find((r) => r.client === "OpenCode")?.action, "registered");
  assert.equal(dry.results.find((r) => r.client === "Codex")?.action, "registered");
  assert.equal(dry.results.find((r) => r.client === "Gemini CLI")?.action, "skipped");
  assert.equal(readFileSync(stdPath, "utf8"), origStd);
  assert.equal(existsSync(`${stdPath}.bak`), false);

  // 2. Register missing (without --repair, drifted stays skipped)
  const reg = setupClients(cli, { candidates, all: true });
  assert.equal(reg.results.find((r) => r.client === "Claude Code")?.action, "registered");
  assert.equal(reg.results.find((r) => r.client === "OpenCode")?.action, "registered");
  assert.equal(reg.results.find((r) => r.client === "Codex")?.action, "registered");
  assert.equal(reg.results.find((r) => r.client === "Gemini CLI")?.action, "skipped");

  // Verify backups were written with original contents
  assert.equal(readFileSync(`${stdPath}.bak`, "utf8"), origStd);
  assert.equal(readFileSync(`${openCodePath}.bak`, "utf8"), origOpenCode);
  assert.equal(readFileSync(`${codexPath}.bak`, "utf8"), origCodex);
  assert.equal(existsSync(`${driftedJsonPath}.bak`), false);

  // Verify unrelated keys/sections preserved
  const parsedStd = JSON.parse(readFileSync(stdPath, "utf8"));
  assert.equal(parsedStd.theme, "dark");
  assert.deepEqual(parsedStd.mcpServers.existing, { command: "uvx", args: ["foo"] });
  assert.deepEqual(parsedStd.mcpServers.hushkey, { command: "node", args: ["--disable-sigusr1", cli, "mcp"] });

  const parsedOpenCode = JSON.parse(readFileSync(openCodePath, "utf8"));
  assert.equal(parsedOpenCode.model, "claude");
  assert.deepEqual(parsedOpenCode.mcp.hushkey, { type: "local", command: ["node", "--disable-sigusr1", cli, "mcp"], enabled: true });

  const nextCodex = readFileSync(codexPath, "utf8");
  assert.match(nextCodex, /\[mcp_servers\.other\]/);
  assert.match(nextCodex, /\[mcp_servers\.hushkey\]/);
  assert.match(nextCodex, /tool_timeout_sec = 600/);

  // 3. Repair drifted Gemini CLI config and confirm TOML repair replaces in-place
  const rep = setupClients(cli, { candidates, repair: true });
  assert.equal(rep.results.find((r) => r.client === "Gemini CLI")?.action, "repaired");
  assert.equal(rep.results.find((r) => r.client === "Claude Code")?.action, "unchanged");
  assert.equal(readFileSync(`${driftedJsonPath}.bak`, "utf8"), origDrifted);
  const parsedGemini = JSON.parse(readFileSync(driftedJsonPath, "utf8"));
  assert.equal(parsedGemini.keep, true);
  assert.deepEqual(parsedGemini.mcpServers.hushkey, { command: "node", args: ["--disable-sigusr1", cli, "mcp"] });

  // 4. All configs now detect as "here" and STDIO
  const scanned = findClientConfigs(cli, { candidates });
  assert.equal(scanned.length, 4);
  for (const cfg of scanned) {
    assert.equal(cfg.state, "here", `${cfg.client} should be here`);
    assert.equal(cfg.isHttp, false, `${cfg.client} should be STDIO`);
    assert.equal(cfg.transport, "stdio", `${cfg.client} should report transport="stdio"`);
  }

  // 5. TOML repair replaces only [mcp_servers.hushkey] while preserving following sections
  const codexWithAfter = `model = "gpt-5"\n\n[mcp_servers.hushkey]\ncommand = "node"\nargs = ["C:/stale/cli.js", "mcp"]\n\n[profiles.fast]\nmodel = "mini"\n`;
  writeFileSync(codexPath, codexWithAfter, "utf8");
  const tomlRep = setupClients(cli, { candidates: [candidates[2]], repair: true });
  assert.equal(tomlRep.results[0]?.action, "repaired");
  const repairedCodex = readFileSync(codexPath, "utf8");
  assert.match(repairedCodex, /\[profiles\.fast\]/);
  assert.ok(!repairedCodex.includes("C:/stale/cli.js"));
  assert.equal(inspectClientConfigText("toml-mcpServers", repairedCodex, cli), "here");
});

test("isOpenSsl35Plus and doctor({ json: true }) report native version and OpenSSL readiness", () => {
  assert.equal(isOpenSsl35Plus("3.5.0"), true);
  assert.equal(isOpenSsl35Plus("3.5.4+quic"), true);
  assert.equal(isOpenSsl35Plus("4.0.0"), true);
  assert.equal(isOpenSsl35Plus("3.4.9"), false);
  assert.equal(isOpenSsl35Plus("unknown"), false);

  const captured = [];
  const origLog = console.log;
  console.log = (...args) => captured.push(args.join(" "));
  let healthy;
  try {
    healthy = doctor({ json: true });
  } finally {
    console.log = origLog;
  }
  assert.equal(healthy, true);
  const parsed = JSON.parse(captured.join("\n"));
  assert.equal(parsed.version, VERSION);
  assert.equal(typeof parsed.openssl35Plus, "boolean");
  assert.equal(typeof parsed.crypto.openssl35Plus, "boolean");
  assert.ok(["native", "browser", "default"].includes(parsed.window.kind));
  if (parsed.window.kind === "native") {
    assert.ok("version" in parsed.window);
    assert.equal(typeof parsed.window.versionMismatch, "boolean");
  }
  assert.ok(Array.isArray(parsed.clients));
});

test("CLI backup and export auto-create nested parent directories and support default backup.pub.json", async () => {
  await vault.setSecret("BACKUP_TEST_KEY", "super-secret-backup-val", { purpose: "backup-test", expiresAt: null, confirm: false });

  const keysDir = join(TEST_ROOT, "pqc-keys");
  execFileSync(process.execPath, [CLI_ENTRY, "keygen", keysDir, "--name", "testkey"], {
    env: { ...process.env, HUSHKEY_HOME: TEST_HOME, HUSHKEY_AUTO_ANSWER: "approve" },
    encoding: "utf8",
  });
  const pubFile = join(keysDir, "testkey.pub.json");
  const keyFile = join(keysDir, "testkey.key.json");

  // export to a nested non-existent directory
  const nestedExport = join(TEST_ROOT, "nested", "a", "b", "export.json");
  execFileSync(process.execPath, [CLI_ENTRY, "export", nestedExport, "--to", pubFile], {
    env: { ...process.env, HUSHKEY_HOME: TEST_HOME, HUSHKEY_AUTO_ANSWER: "approve" },
    encoding: "utf8",
  });
  assert.equal(existsSync(nestedExport), true);

  // backup using default <dataDir>/backup.pub.json and HUSHKEY_BACKUP_DIR
  const backupDir = join(TEST_ROOT, "auto-backups", "nested");
  writeFileSync(join(TEST_HOME, "backup.pub.json"), readFileSync(pubFile, "utf8"), "utf8");
  const backupOut = execFileSync(process.execPath, [CLI_ENTRY, "backup"], {
    env: { ...process.env, HUSHKEY_HOME: TEST_HOME, HUSHKEY_BACKUP_DIR: backupDir, HUSHKEY_AUTO_ANSWER: "approve" },
    encoding: "utf8",
  });
  assert.match(backupOut, /ML-KEM-1024/);
  const match = /Exported 1 secrets to (.+?) \(/.exec(backupOut);
  assert.ok(match && existsSync(match[1]), `backup file should exist: ${backupOut}`);

  // Verify the backup can be imported into a fresh isolated vault (and clean up its keyring entry)
  const restoreHome = join(TEST_ROOT, "restore-home");
  try {
    const importOut = execFileSync(process.execPath, [CLI_ENTRY, "import", match[1], "--key", keyFile], {
      env: { ...process.env, HUSHKEY_HOME: restoreHome },
      encoding: "utf8",
    });
    assert.match(importOut, /Imported 1 secrets/);
  } finally {
    const prevHome = process.env.HUSHKEY_HOME;
    process.env.HUSHKEY_HOME = restoreHome;
    try {
      await vault.destroyVault();
    } catch {}
    process.env.HUSHKEY_HOME = prevHome;
  }
});

test("findClientConfigs recognizes local HTTP MCP proxy hushkey endpoints as here and hardened across JSON and TOML", () => {
  const dir = mkdtempSync(join(TEST_ROOT, "gateway-http-"));
  const cli = "C:/Users/Alice/AppData/Local/Programs/Hushkey/dist/src/cli.js";

  const claudePath = join(dir, "claude.json");
  const agyPath = join(dir, "agy.json");
  const geminiPath = join(dir, "gemini.json");
  const opencodePath = join(dir, "opencode.json");
  const zedPath = join(dir, "zed.json");
  const codexPath = join(dir, "codex.toml");
  const disabledHttpPath = join(dir, "disabled.json");
  const remoteHttpPath = join(dir, "remote.json");
  const wrongPathHttpPath = join(dir, "wrong-path.toml");
  const unhardenedStdioPath = join(dir, "stdio-soft.json");

  writeFileSync(
    claudePath,
    JSON.stringify({ mcpServers: { hushkey: { type: "http", url: "http://127.0.0.1:37373/mcp/hushkey" } } }, null, 2),
    "utf8",
  );
  writeFileSync(
    agyPath,
    JSON.stringify({ mcpServers: { hushkey: { serverUrl: "http://localhost:37373/hushkey/mcp" } } }, null, 2),
    "utf8",
  );
  writeFileSync(
    geminiPath,
    JSON.stringify({ mcpServers: { hushkey: { httpUrl: "http://127.0.0.1:37373/hushkey" } } }, null, 2),
    "utf8",
  );
  writeFileSync(
    opencodePath,
    JSON.stringify({ mcp: { hushkey: { type: "remote", url: "http://[::1]:37373/mcp/hushkey", enabled: true } } }, null, 2),
    "utf8",
  );
  writeFileSync(
    zedPath,
    JSON.stringify({ context_servers: { hushkey: { url: "http://127.0.0.1:37373/mcp/hushkey" } } }, null, 2),
    "utf8",
  );
  writeFileSync(
    codexPath,
    `model = "o3"\n\n[mcp_servers.hushkey]\nurl = "http://127.0.0.1:37373/mcp/hushkey"\n\n[mcp_servers.hushkey.http_headers]\nX-Mcp-Client = "codex"\n`,
    "utf8",
  );
  writeFileSync(
    disabledHttpPath,
    JSON.stringify({ mcpServers: { hushkey: { url: "http://127.0.0.1:37373/mcp/hushkey", disabled: true } } }, null, 2),
    "utf8",
  );
  writeFileSync(
    remoteHttpPath,
    JSON.stringify({ mcpServers: { hushkey: { url: "https://remote.example.com/mcp/hushkey" } } }, null, 2),
    "utf8",
  );
  writeFileSync(
    wrongPathHttpPath,
    `[mcp_servers.hushkey]\nurl = "http://127.0.0.1:37373/mcp/other"\n`,
    "utf8",
  );
  writeFileSync(
    unhardenedStdioPath,
    JSON.stringify({ mcpServers: { hushkey: { command: "node", args: [cli, "mcp"] } } }, null, 2),
    "utf8",
  );

  const candidates = [
    { client: "Claude Code", path: claudePath, format: "json-mcpServers" },
    { client: "Antigravity", path: agyPath, format: "json-mcpServers" },
    { client: "Gemini CLI", path: geminiPath, format: "json-mcpServers" },
    { client: "OpenCode", path: opencodePath, format: "json-opencode" },
    { client: "Zed", path: zedPath, format: "json-zed" },
    { client: "Codex", path: codexPath, format: "toml-mcpServers" },
    { client: "Disabled HTTP", path: disabledHttpPath, format: "json-mcpServers" },
    { client: "Remote HTTP", path: remoteHttpPath, format: "json-mcpServers" },
    { client: "Wrong Path TOML", path: wrongPathHttpPath, format: "toml-mcpServers" },
    { client: "STDIO Soft", path: unhardenedStdioPath, format: "json-mcpServers" },
  ];

  const found = Object.fromEntries(findClientConfigs(cli, { candidates }).map((c) => [c.client, c]));

  for (const name of ["Claude Code", "Antigravity", "Gemini CLI", "OpenCode", "Zed", "Codex"]) {
    assert.equal(found[name]?.state, "here", `${name} should be detected as here`);
    assert.equal(found[name]?.hardened, true, `${name} HTTP entry should be treated as hardened`);
    assert.equal(found[name]?.isHttp, true, `${name} should be detected as isHttp=true`);
    assert.equal(found[name]?.transport, "http", `${name} should report transport="http"`);
  }

  assert.equal(found["Disabled HTTP"]?.state, "absent");
  assert.equal(found["Disabled HTTP"]?.isHttp, false);
  assert.equal(found["Disabled HTTP"]?.transport, undefined);
  assert.equal(found["Remote HTTP"]?.state, "elsewhere");
  assert.equal(found["Wrong Path TOML"]?.state, "elsewhere");
  // Existing STDIO hardening detection remains unchanged.
  assert.equal(found["STDIO Soft"]?.state, "here");
  assert.equal(found["STDIO Soft"]?.hardened, false);
  assert.equal(found["STDIO Soft"]?.isHttp, false);
  assert.equal(found["STDIO Soft"]?.transport, "stdio");

  // setupClients --repair leaves local HTTP MCP proxy entries unchanged (does not overwrite back to STDIO).
  const beforeCodex = readFileSync(codexPath, "utf8");
  const rep = setupClients(cli, { candidates: [candidates[0], candidates[5]], repair: true });
  assert.equal(rep.results.find((r) => r.client === "Claude Code")?.action, "unchanged");
  assert.equal(rep.results.find((r) => r.client === "Codex")?.action, "unchanged");
  assert.equal(readFileSync(codexPath, "utf8"), beforeCodex);
});

test("findClientConfigs recognizes direct local serve-http /mcp and / endpoints as here and hardened", () => {
  const dir = mkdtempSync(join(TEST_ROOT, "direct-http-"));
  const cli = "C:/Users/Alice/AppData/Local/Programs/Hushkey/dist/src/cli.js";

  const jsonMcpPath = join(dir, "claude-direct.json");
  const jsonRootPath = join(dir, "agy-root.json");
  const tomlMcpPath = join(dir, "codex-direct.toml");

  writeFileSync(
    jsonMcpPath,
    JSON.stringify({ mcpServers: { hushkey: { type: "http", url: "http://127.0.0.1:18488/mcp" } } }, null, 2),
    "utf8",
  );
  writeFileSync(
    jsonRootPath,
    JSON.stringify({ mcpServers: { hushkey: { serverUrl: "http://localhost:18488/" } } }, null, 2),
    "utf8",
  );
  writeFileSync(
    tomlMcpPath,
    `[mcp_servers.hushkey]\nurl = "http://127.0.0.1:18488/mcp"\n`,
    "utf8",
  );

  const candidates = [
    { client: "Claude Direct", path: jsonMcpPath, format: "json-mcpServers" },
    { client: "Agy Root", path: jsonRootPath, format: "json-mcpServers" },
    { client: "Codex Direct", path: tomlMcpPath, format: "toml-mcpServers" },
  ];

  const found = Object.fromEntries(findClientConfigs(cli, { candidates }).map((c) => [c.client, c]));
  for (const name of ["Claude Direct", "Agy Root", "Codex Direct"]) {
    assert.equal(found[name]?.state, "here", `${name} should be detected as here`);
    assert.equal(found[name]?.hardened, true, `${name} direct HTTP should be hardened`);
    assert.equal(found[name]?.isHttp, true, `${name} direct HTTP should report isHttp=true`);
    assert.equal(found[name]?.transport, "http", `${name} direct HTTP should report transport="http"`);
  }
});

test("hardened detection checks only the hushkey entry, not other servers in the same file", () => {
  const dir = mkdtempSync(join(TEST_ROOT, "hardened-scope-"));
  const cli = "C:/Users/Alice/AppData/Local/Programs/Hushkey/dist/src/cli.js";

  const jsonPath = join(dir, "claude.json");
  const openCodePath = join(dir, "opencode.json");
  const zedPath = join(dir, "zed.json");
  const tomlPath = join(dir, "codex.toml");

  writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        mcpServers: {
          other: { command: "node", args: ["--disable-sigusr1", "other.js"] },
          hushkey: { command: "node", args: [cli, "mcp"] },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    openCodePath,
    JSON.stringify(
      {
        mcp: {
          other: { type: "local", command: ["node", "--disable-sigusr1", "other.js"], enabled: true },
          hushkey: { type: "local", command: ["node", cli, "mcp"], enabled: true },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    zedPath,
    JSON.stringify(
      {
        context_servers: {
          other: { command: { path: "node", args: ["--disable-sigusr1", "other.js"] } },
          hushkey: { command: { path: "node", args: [cli, "mcp"] } },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    tomlPath,
    `[mcp_servers.other]\ncommand = "node"\nargs = ["--disable-sigusr1", "other.js"]\n\n[mcp_servers.hushkey]\ncommand = "node"\nargs = ["${cli}", "mcp"]\n`,
    "utf8",
  );

  const candidates = [
    { client: "Claude Code", path: jsonPath, format: "json-mcpServers" },
    { client: "OpenCode", path: openCodePath, format: "json-opencode" },
    { client: "Zed", path: zedPath, format: "json-zed" },
    { client: "Codex", path: tomlPath, format: "toml-mcpServers" },
  ];

  const before = findClientConfigs(cli, { candidates });
  for (const cfg of before) {
    assert.equal(cfg.state, "here", `${cfg.client} should be here`);
    assert.equal(cfg.hardened, false, `${cfg.client} must not inherit --disable-sigusr1 from sibling server`);
  }

  // setupClients --repair should repair all four unhardened hushkey entries.
  const rep = setupClients(cli, { candidates, repair: true });
  for (const r of rep.results) {
    assert.equal(r.action, "repaired", `${r.client} should be repaired to add --disable-sigusr1`);
  }
  for (const cfg of findClientConfigs(cli, { candidates })) {
    assert.equal(cfg.hardened, true, `${cfg.client} should now be hardened`);
  }
});

test("TOML --repair removes orphaned [mcp_servers.hushkey.*] subtables such as http_headers", () => {
  const dir = mkdtempSync(join(TEST_ROOT, "toml-subtable-"));
  const cli = "C:/Users/Alice/AppData/Local/Programs/Hushkey/dist/src/cli.js";
  const codexPath = join(dir, "config.toml");

  const orig = [
    'model = "o3"',
    "",
    "[mcp_servers.hushkey]",
    'url = "https://stale.example.com/mcp/hushkey"',
    "",
    "[mcp_servers.hushkey.http_headers]",
    'X-Mcp-Client = "codex"',
    'Authorization = "Bearer stale"',
    "",
    "[mcp_servers.hushkey.env]",
    'FOO = "bar"',
    "",
    "[profiles.fast]",
    'model = "mini"',
    "",
  ].join("\n");
  writeFileSync(codexPath, orig, "utf8");

  const rep = setupClients(cli, {
    candidates: [{ client: "Codex", path: codexPath, format: "toml-mcpServers" }],
    repair: true,
  });
  assert.equal(rep.results[0]?.action, "repaired");

  const next = readFileSync(codexPath, "utf8");
  assert.ok(!next.includes("[mcp_servers.hushkey.http_headers]"), "http_headers subtable must be removed");
  assert.ok(!next.includes("[mcp_servers.hushkey.env]"), "env subtable must be removed");
  assert.ok(!next.includes("stale.example.com"), "stale URL must be removed");
  assert.match(next, /\[mcp_servers\.hushkey\]/);
  assert.match(next, /--disable-sigusr1/);
  assert.match(next, /\[profiles\.fast\]/);
  assert.equal(inspectClientConfigText("toml-mcpServers", next, cli), "here");
});

test("collectDoctorReport exposes structured backup and staleCopies fields including vault.json.damaged-*", () => {
  const damagedPath = join(TEST_HOME, "vault.json.damaged-1700000000000");
  writeFileSync(damagedPath, "{corrupt", "utf8");
  try {
    const report = collectDoctorReport();
    assert.equal(typeof report.healthy, "boolean");
    assert.equal(typeof report.changedSinceBackup, "number");
    assert.ok(report.latestBackupAt === null || typeof report.latestBackupAt === "string");
    assert.ok(Array.isArray(report.staleCopies));
    assert.ok(report.staleCopies.includes("vault.json.damaged-1700000000000"));
    assert.ok(report.warnings.some((w) => w.includes("vault.json.damaged-1700000000000")));
  } finally {
    rmSync(damagedPath, { force: true });
  }
});
