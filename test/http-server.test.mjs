import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// Prevent accidental approval prompts from opening desktop windows in tests.
process.env.HUSHKEY_AUTO_ANSWER ??= "decline";

const ROOT = mkdtempSync(join(tmpdir(), "hushkey-http-"));
const HOME = join(ROOT, "vault-home");
mkdirSync(HOME, { recursive: true });
process.env.HUSHKEY_HOME = HOME;

const CLI_ENTRY = fileURLToPath(new URL("../dist/src/cli.js", import.meta.url));
const vault = await import("../dist/src/vault.js");
const runner = await import("../dist/src/runner.js");
const { VERSION } = await import("../dist/src/version.js");
const { probeHttpService } = await import("../dist/src/doctor.js");
const { createHushkeyHttpServer } = await import("../dist/src/http-server.js");

const openServers = new Set();

async function startTestServer(options) {
  const handle = await createHushkeyHttpServer(options);
  openServers.add(handle);
  const origClose = handle.close;
  handle.close = async () => {
    openServers.delete(handle);
    await origClose();
  };
  return handle;
}

after(async () => {
  await Promise.allSettled(Array.from(openServers, (srv) => srv.close()));
  try {
    await vault.destroyVault();
  } catch {}
  rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function rawRequest({ port, method = "GET", path = "/", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {}
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function parseMcpBody(res) {
  const ct = String(res.headers["content-type"] ?? "");
  if (ct.includes("application/json")) {
    return JSON.parse(res.text);
  }
  if (ct.includes("text/event-stream")) {
    const messages = [];
    for (const line of res.text.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const data = line.slice(5).trim();
        if (data) messages.push(JSON.parse(data));
      }
    }
    return messages.length === 1 ? messages[0] : messages;
  }
  throw new Error(`Unexpected content-type "${ct}" (status ${res.status}): ${res.text}`);
}

async function mcpPost(port, token, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  const res = await rawRequest({
    port,
    method: "POST",
    path: "/mcp",
    headers: {
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "content-length": String(Buffer.byteLength(body)),
      ...extraHeaders,
    },
    body,
  });
  return { res, rpc: res.status === 200 ? parseMcpBody(res) : undefined };
}

test("refuses to start without a non-empty token (fail-closed)", async () => {
  const prevToken = process.env.HUSHKEY_HTTP_TOKEN;
  const prevFile = process.env.HUSHKEY_HTTP_TOKEN_FILE;
  delete process.env.HUSHKEY_HTTP_TOKEN;
  delete process.env.HUSHKEY_HTTP_TOKEN_FILE;
  try {
    await assert.rejects(() => createHushkeyHttpServer({ port: 0 }), /Refusing to start/);
    await assert.rejects(() => createHushkeyHttpServer({ port: 0, token: "   " }), /Refusing to start/);

    const emptyFile = join(ROOT, "empty-token.txt");
    writeFileSync(emptyFile, "   \n", "utf8");
    await assert.rejects(() => createHushkeyHttpServer({ port: 0, tokenFile: emptyFile }), /empty/);

    const missingFile = join(ROOT, "does-not-exist-token.txt");
    await assert.rejects(() => createHushkeyHttpServer({ port: 0, tokenFile: missingFile }), /failed to read/);

    // Explicit empty token must fail even when HUSHKEY_HTTP_TOKEN is present in env.
    process.env.HUSHKEY_HTTP_TOKEN = "env-fallback-token";
    await assert.rejects(() => createHushkeyHttpServer({ port: 0, token: "" }), /Refusing to start/);
  } finally {
    if (prevToken === undefined) delete process.env.HUSHKEY_HTTP_TOKEN;
    else process.env.HUSHKEY_HTTP_TOKEN = prevToken;
    if (prevFile === undefined) delete process.env.HUSHKEY_HTTP_TOKEN_FILE;
    else process.env.HUSHKEY_HTTP_TOKEN_FILE = prevFile;
  }
});

test("reads token from --token-file, serves /healthz without auth or vault unlock, and enforces Origin/Host/Auth/Method/413", async () => {
  const tokenFile = join(ROOT, "bearer-token.txt");
  writeFileSync(tokenFile, "  test-file-token-xyz  \n", "utf8");
  const srv = await startTestServer({ host: "127.0.0.1", port: 0, tokenFile });
  assert.ok(srv.port > 0);
  assert.ok(srv.allowedHosts.includes(`127.0.0.1:${srv.port}`));
  assert.ok(srv.allowedHosts.includes(`localhost:${srv.port}`));
  assert.ok(srv.allowedHosts.includes(`[::1]:${srv.port}`));

  // GET /healthz requires no auth and does not touch or unlock the vault.
  const health = await rawRequest({ port: srv.port, path: "/healthz", headers: { host: `127.0.0.1:${srv.port}` } });
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, {
    ok: true,
    service: "hushkey",
    version: VERSION,
    transport: "streamable-http",
    hardened: process.execArgv.includes("--disable-sigusr1"),
    activeRequests: 0,
    unlockedCached: false,
  });
  assert.equal(vault.hasCachedKey(), false);

  // Mixed-case localhost Host header is accepted.
  const upperHostHealth = await rawRequest({ port: srv.port, path: "/healthz", headers: { host: `LOCALHOST:${srv.port}` } });
  assert.equal(upperHostHealth.status, 200);

  // Non-GET on /healthz -> 405
  const postHealth = await rawRequest({ port: srv.port, method: "POST", path: "/healthz", headers: { host: `127.0.0.1:${srv.port}` } });
  assert.equal(postHealth.status, 405);
  assert.equal(postHealth.headers.allow, "GET");

  // Non-empty Origin -> 403 across all routes
  for (const [method, path] of [["GET", "/healthz"], ["POST", "/mcp"], ["POST", "/admin/shutdown"]]) {
    const res = await rawRequest({
      port: srv.port,
      method,
      path,
      headers: {
        host: `127.0.0.1:${srv.port}`,
        origin: "https://evil.example",
        authorization: "Bearer test-file-token-xyz",
      },
    });
    assert.equal(res.status, 403, `${method} ${path} with Origin must be 403`);
  }

  // Disallowed Host (wrong domain or wrong port, including port 0) -> 403
  for (const badHost of ["evil.example:18488", "127.0.0.1:0", `127.0.0.1:${srv.port + 1}`]) {
    const res = await rawRequest({
      port: srv.port,
      path: "/healthz",
      headers: { host: badHost },
    });
    assert.equal(res.status, 403, `Host ${badHost} must be 403`);
  }

  // Unknown path -> 404
  const notFound = await rawRequest({ port: srv.port, path: "/unknown", headers: { host: `127.0.0.1:${srv.port}` } });
  assert.equal(notFound.status, 404);

  // Missing / wrong Bearer token on /mcp -> 401
  for (const auth of [undefined, "Basic dXNlcjpwYXNz", "Bearer wrong-token", "Bearer "]) {
    const headers = { host: `127.0.0.1:${srv.port}`, ...(auth !== undefined ? { authorization: auth } : {}) };
    const res = await rawRequest({ port: srv.port, method: "POST", path: "/mcp", headers });
    assert.equal(res.status, 401, `auth=${String(auth)} must be 401`);
    assert.match(String(res.headers["www-authenticate"]), /Bearer/i);
  }

  // Authorized GET /mcp -> 405 with Allow: POST (prevents idle SSE streams)
  const getMcp = await rawRequest({
    port: srv.port,
    method: "GET",
    path: "/mcp",
    headers: {
      host: `127.0.0.1:${srv.port}`,
      authorization: "Bearer test-file-token-xyz",
      accept: "text/event-stream",
    },
  });
  assert.equal(getMcp.status, 405);
  assert.equal(getMcp.headers.allow, "POST, DELETE");

  // Oversized POST body (> 4 MiB) -> 413
  const tooLarge = await rawRequest({
    port: srv.port,
    method: "POST",
    path: "/mcp",
    headers: {
      host: `127.0.0.1:${srv.port}`,
      authorization: "Bearer test-file-token-xyz",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "content-length": String(4 * 1024 * 1024 + 1024),
    },
  });
  assert.equal(tooLarge.status, 413);

  await srv.close();
});

test("supports custom allowedHosts while keeping /admin/shutdown restricted to loopback Host", async () => {
  const token = "custom-host-token";
  const srv = await startTestServer({
    host: "127.0.0.1",
    port: 0,
    token,
    allowedHosts: ["proxy.internal:18488"],
  });

  const okHealth = await rawRequest({
    port: srv.port,
    path: "/healthz",
    headers: { host: "proxy.internal:18488" },
  });
  assert.equal(okHealth.status, 200);

  // Even though proxy.internal:18488 is in allowedHosts, /admin/shutdown must still reject non-loopback Host.
  const deniedShutdown = await rawRequest({
    port: srv.port,
    method: "POST",
    path: "/admin/shutdown",
    headers: {
      host: "proxy.internal:18488",
      authorization: `Bearer ${token}`,
    },
  });
  assert.equal(deniedShutdown.status, 403);

  await srv.close();
});

test("serves stateless MCP over POST /mcp (initialize, tools/list, list_secrets, X-Mcp-Client scope & audit)", async () => {
  await vault.setSecret("HTTP_OPEN", "http-open-secret-value-77", {
    purpose: "http integration test",
    expiresAt: vault.expiryToDate("1h"),
    confirm: false,
  });
  await vault.setSecret("HTTP_GUARDED", "http-guarded-secret-88", {
    purpose: "deploy check",
    expiresAt: null,
    confirm: true,
  });
  await vault.grantTemporaryAccess(["HTTP_GUARDED"], { client: "Codex", cwd: HOME }, 15 * 60_000);

  const token = "mcp-roundtrip-token";
  const srv = await startTestServer({ host: "127.0.0.1", port: 0, token });

  // 1. initialize
  const init = await mcpPost(srv.port, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-http-client", version: "1.0.0" },
    },
  });
  assert.equal(init.res.status, 200);
  assert.equal(init.res.headers["mcp-session-id"], undefined, "stateless mode must not issue a session id");
  assert.equal(init.rpc.result.serverInfo.name, "hushkey");
  assert.equal(init.rpc.result.serverInfo.version, VERSION);
  assert.match(init.rpc.result.instructions, /Never ask the user to paste a secret/);

  // 2. tools/list
  const listed = await mcpPost(srv.port, token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  assert.equal(listed.res.status, 200);
  assert.deepEqual(
    listed.rpc.result.tools.map((t) => t.name).sort(),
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
  const runTool = listed.rpc.result.tools.find((t) => t.name === "run_with_secrets");
  assert.ok(runTool.inputSchema.required.includes("cwd"), "HTTP mode run_with_secrets schema must mark cwd required");

  // 2b. run_with_secrets without cwd, with whitespace cwd, or with relative cwd must fail and never fall back to server process.cwd().
  const missingCwd = await mcpPost(
    srv.port,
    token,
    {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "run_with_secrets",
        arguments: {
          argv: [process.execPath, "-e", "console.log(process.cwd())"],
          secrets: ["HTTP_OPEN"],
        },
      },
    },
    { "x-mcp-client": "codex" },
  );
  assert.equal(missingCwd.res.status, 200);
  assert.ok(
    missingCwd.rpc.error?.code === -32602 || missingCwd.rpc.result?.isError === true,
    `missing cwd must fail, got ${JSON.stringify(missingCwd.rpc)}`,
  );

  for (const [id, badCwd] of [[22, "   "], [23, "."]]) {
    const badRes = await mcpPost(
      srv.port,
      token,
      {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: "run_with_secrets",
          arguments: {
            argv: [process.execPath, "-e", "console.log(process.cwd())"],
            secrets: ["HTTP_OPEN"],
            cwd: badCwd,
            dryRun: true,
          },
        },
      },
      { "x-mcp-client": "codex" },
    );
    assert.equal(badRes.res.status, 200);
    assert.equal(badRes.rpc.result?.isError, true, `bad cwd "${badCwd}" must return tool error`);
    assert.match(badRes.rpc.result.content[0].text, /cwd/i);
  }

  // 3. list_secrets with X-Mcp-Client: codex recognizes Codex grant; other/default/missing headers do not.
  const listWithHeader = async (extraHeaders = {}) => {
    const out = await mcpPost(
      srv.port,
      token,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_secrets", arguments: { names: ["HTTP_GUARDED"], cwd: HOME } },
      },
      extraHeaders,
    );
    assert.equal(out.res.status, 200);
    const bodyText = out.rpc.result.content[0].text;
    assert.ok(!bodyText.includes("http-guarded-secret-88"), "list_secrets must never expose values");
    return JSON.parse(bodyText);
  };

  const asCodex = await listWithHeader({ "x-mcp-client": "codex" });
  assert.equal(asCodex.secrets[0].name, "HTTP_GUARDED");
  assert.equal(asCodex.secrets[0].grantedForScope, true);
  assert.deepEqual(asCodex.grantedForScope, ["HTTP_GUARDED"]);

  const asClaude = await listWithHeader({ "x-mcp-client": "claude-code" });
  assert.equal(asClaude.secrets[0].grantedForScope, false);
  assert.deepEqual(asClaude.grantedForScope, []);

  const asDefault = await listWithHeader({ "x-mcp-client": "default" });
  assert.equal(asDefault.secrets[0].grantedForScope, false);

  const withoutHeader = await listWithHeader();
  assert.equal(withoutHeader.secrets[0].grantedForScope, false);

  // 4. run_with_secrets with X-Mcp-Client: codex redacts output and records client="Codex" in audit log.
  const runOut = await mcpPost(
    srv.port,
    token,
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "run_with_secrets",
        arguments: {
          argv: [process.execPath, "-e", "console.log('val=' + process.env.HTTP_OPEN)"],
          secrets: ["HTTP_OPEN"],
          cwd: HOME,
        },
      },
    },
    { "x-mcp-client": "codex" },
  );
  assert.equal(runOut.res.status, 200);
  const runJson = JSON.parse(runOut.rpc.result.content[0].text);
  assert.equal(runJson.exitCode, 0);
  assert.equal(runJson.stdout.trim(), "val=[hushkey:HTTP_OPEN]");
  assert.ok(!runJson.stdout.includes("http-open-secret-value-77"));

  const activityOut = await mcpPost(srv.port, token, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "recent_activity", arguments: { name: "HTTP_OPEN", limit: 5 } },
  });
  const activityJson = JSON.parse(activityOut.rpc.result.content[0].text);
  assert.ok(activityJson.activities.some((entry) => entry.event === "run" && entry.client === "Codex"));

  // 5. Official MCP SDK StreamableHTTPClientTransport roundtrip with X-Mcp-Client header.
  const sdkClient = new Client({ name: "sdk-smoke", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(srv.url), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Mcp-Client": "codex",
      },
    },
  });
  await sdkClient.connect(transport);
  try {
    const { tools } = await sdkClient.listTools();
    assert.equal(tools.length, 11);
    const res = await sdkClient.callTool({ name: "list_secrets", arguments: { names: ["HTTP_GUARDED"], cwd: HOME } });
    const parsed = JSON.parse(res.content[0].text);
    assert.deepEqual(parsed.grantedForScope, ["HTTP_GUARDED"]);
  } finally {
    await sdkClient.close();
  }

  // 6. Custom clientHeader name is normalized to lowercase and honored.
  const customSrv = await startTestServer({
    host: "127.0.0.1",
    port: 0,
    token,
    clientHeader: "X-Custom-Agent",
  });
  assert.equal(customSrv.clientHeader, "x-custom-agent");
  const customRes = await mcpPost(
    customSrv.port,
    token,
    {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "list_secrets", arguments: { names: ["HTTP_GUARDED"], cwd: HOME } },
    },
    { "x-custom-agent": "codex" },
  );
  assert.equal(customRes.res.status, 200);
  const customParsed = JSON.parse(customRes.rpc.result.content[0].text);
  assert.deepEqual(customParsed.grantedForScope, ["HTTP_GUARDED"]);

  await customSrv.close();
  await srv.close();
});

test("POST /admin/shutdown validates method/auth and gracefully closes the server", async () => {
  const token = "shutdown-test-token";
  let shutdownCalled = false;
  let resolveShutdown;
  const shutdownDone = new Promise((resolve) => {
    resolveShutdown = resolve;
  });

  const srv = await startTestServer({
    host: "127.0.0.1",
    port: 0,
    token,
    onShutdown: () => {
      shutdownCalled = true;
      resolveShutdown();
    },
  });

  // GET -> 405
  const badMethod = await rawRequest({
    port: srv.port,
    method: "GET",
    path: "/admin/shutdown",
    headers: { host: `127.0.0.1:${srv.port}`, authorization: `Bearer ${token}` },
  });
  assert.equal(badMethod.status, 405);
  assert.equal(badMethod.headers.allow, "POST");

  // Missing auth -> 401
  const noAuth = await rawRequest({
    port: srv.port,
    method: "POST",
    path: "/admin/shutdown",
    headers: { host: `127.0.0.1:${srv.port}` },
  });
  assert.equal(noAuth.status, 401);

  // Authorized POST -> 200 and closes server
  const ok = await rawRequest({
    port: srv.port,
    method: "POST",
    path: "/admin/shutdown",
    headers: { host: `127.0.0.1:${srv.port}`, authorization: `Bearer ${token}` },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true, shuttingDown: true });

  await shutdownDone;
  assert.equal(shutdownCalled, true);
  assert.equal(srv.server.listening, false);
  openServers.delete(srv);
});

test("CLI serve-http prints help, fails closed without token, and exits cleanly on /admin/shutdown", async () => {
  const help = spawnSync(process.execPath, [CLI_ENTRY, "serve-http", "--help"], {
    env: { ...process.env, HUSHKEY_HOME: HOME },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage\n  hushkey serve-http\b/);

  const noTokenEnv = { ...process.env, HUSHKEY_HOME: HOME };
  delete noTokenEnv.HUSHKEY_HTTP_TOKEN;
  delete noTokenEnv.HUSHKEY_HTTP_TOKEN_FILE;
  const noToken = spawnSync(process.execPath, [CLI_ENTRY, "serve-http", "--port", "0"], {
    env: noTokenEnv,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(noToken.status, 1);
  assert.match(noToken.stderr, /Refusing to start/);

  const cliTokenFile = join(ROOT, "cli-token.txt");
  writeFileSync(cliTokenFile, "cli-serve-http-token\n", "utf8");
  const child = spawn(
    process.execPath,
    [CLI_ENTRY, "serve-http", "--host", "127.0.0.1", "--port", "0", "--token-file", cliTokenFile],
    {
      env: noTokenEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );

  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });

  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for serve-http startup. stdout=${stdout} stderr=${stderr}`)), 10_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`serve-http exited early with code ${code}. stderr=${stderr}`));
      });
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        const match = /listening on http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(stdout);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
    });

    const health = await rawRequest({ port, path: "/healthz", headers: { host: `127.0.0.1:${port}` } });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const shutdown = await rawRequest({
      port,
      method: "POST",
      path: "/admin/shutdown",
      headers: { host: `127.0.0.1:${port}`, authorization: "Bearer cli-serve-http-token" },
    });
    assert.equal(shutdown.status, 200);
    assert.deepEqual(shutdown.json, { ok: true, shuttingDown: true });

    const { code } = await exitPromise;
    assert.equal(code, 0, `expected clean exit 0, stderr=${stderr}`);
  } finally {
    if (child.exitCode === null) child.kill();
  }
});

test("HUSHKEY_HTTP_TOKEN and all HUSHKEY_* env vars never leak to child processes and are redacted", async () => {
  await vault.setSecret("HTTP_ENV_LEAK_TEST", "http-leak-secret-val-91", {
    purpose: "env leak check",
    expiresAt: vault.expiryToDate("1h"),
    confirm: false,
  });

  const prevHttpToken = process.env.HUSHKEY_HTTP_TOKEN;
  const prevCustom = process.env.HUSHKEY_TEST_LEAK;
  const prevPass = process.env.HUSHKEY_PASSPHRASE;
  const httpTokenValue = "super-secret-http-bearer-token-987654321";
  const passValue = "super-secret-vault-passphrase-123456";
  process.env.HUSHKEY_HTTP_TOKEN = httpTokenValue;
  process.env.HUSHKEY_TEST_LEAK = "should-never-enter-child";
  process.env.HUSHKEY_PASSPHRASE = passValue;

  const srv = await startTestServer({ host: "127.0.0.1", port: 0, token: httpTokenValue });
  try {
    const script = [
      "const leaked = Object.keys(process.env).filter((k) => k.toUpperCase().startsWith('HUSHKEY_'));",
      "console.log('leaked=' + JSON.stringify(leaked));",
      `console.log('echo_tok=${httpTokenValue}');`,
      `console.log('echo_pass=${passValue}');`,
    ].join("\n");

    const runOut = await mcpPost(
      srv.port,
      httpTokenValue,
      {
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: {
          name: "run_with_secrets",
          arguments: {
            argv: [process.execPath, "-e", script],
            secrets: ["HTTP_ENV_LEAK_TEST"],
            cwd: HOME,
          },
        },
      },
      { "x-mcp-client": "codex" },
    );
    assert.equal(runOut.res.status, 200);
    assert.equal(runOut.rpc.result?.isError, false);
    const runJson = JSON.parse(runOut.rpc.result.content[0].text);
    assert.equal(runJson.exitCode, 0);
    assert.match(runJson.stdout, /leaked=\[\]/);
    assert.ok(!runJson.stdout.includes(httpTokenValue), "HUSHKEY_HTTP_TOKEN value must be redacted");
    assert.ok(!runJson.stdout.includes(passValue), "HUSHKEY_PASSPHRASE value must be redacted");
    assert.match(runJson.stdout, /echo_tok=\[hushkey:http bearer token\]/);
    assert.match(runJson.stdout, /echo_pass=\[hushkey:vault passphrase\]/);
  } finally {
    await srv.close();
    if (prevHttpToken === undefined) delete process.env.HUSHKEY_HTTP_TOKEN;
    else process.env.HUSHKEY_HTTP_TOKEN = prevHttpToken;
    if (prevCustom === undefined) delete process.env.HUSHKEY_TEST_LEAK;
    else process.env.HUSHKEY_TEST_LEAK = prevCustom;
    if (prevPass === undefined) delete process.env.HUSHKEY_PASSPHRASE;
    else process.env.HUSHKEY_PASSPHRASE = prevPass;
    await vault.deleteSecret("HTTP_ENV_LEAK_TEST");
  }
});

test("HTTP MCP enforces POST/DELETE methods, returns -32700 on invalid JSON, and rejects Windows drive-relative cwd", async () => {
  const token = "method-and-json-token";
  const srv = await startTestServer({ host: "127.0.0.1", port: 0, token });
  try {
    // Non-POST/DELETE methods (PUT, PATCH, OPTIONS, GET) must return 405 without entering MCP.
    for (const method of ["GET", "PUT", "PATCH", "OPTIONS"]) {
      const res = await rawRequest({
        port: srv.port,
        method,
        path: "/mcp",
        headers: {
          host: `127.0.0.1:${srv.port}`,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: method === "PUT" || method === "PATCH" ? "{not-json" : undefined,
      });
      assert.equal(res.status, 405, `${method} /mcp must return 405`);
      assert.equal(res.headers.allow, "POST, DELETE");
    }

    // DELETE /mcp returns 200 { ok: true }.
    const delRes = await rawRequest({
      port: srv.port,
      method: "DELETE",
      path: "/mcp",
      headers: {
        host: `127.0.0.1:${srv.port}`,
        authorization: `Bearer ${token}`,
      },
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(delRes.json, { ok: true });

    // Invalid JSON on POST /mcp returns standard JSON-RPC -32700 Parse error.
    const badJson = await rawRequest({
      port: srv.port,
      method: "POST",
      path: "/mcp",
      headers: {
        host: `127.0.0.1:${srv.port}`,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{not valid json",
    });
    assert.equal(badJson.status, 400);
    assert.deepEqual(badJson.json, {
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error" },
      id: null,
    });

    // Windows drive-relative paths like "/foo" and "\\foo" must be rejected in HTTP mode.
    if (process.platform === "win32") {
      await vault.setSecret("HTTP_WIN_CWD", "win-cwd-val-42", { expiresAt: null, confirm: false });
      try {
        for (const badCwd of ["/foo", "\\foo", "C:relative"]) {
          const runBad = await mcpPost(
            srv.port,
            token,
            {
              jsonrpc: "2.0",
              id: 201,
              method: "tools/call",
              params: {
                name: "run_with_secrets",
                arguments: {
                  argv: [process.execPath, "-e", "console.log(1)"],
                  secrets: ["HTTP_WIN_CWD"],
                  cwd: badCwd,
                  dryRun: true,
                },
              },
            },
            { "x-mcp-client": "codex" },
          );
          assert.equal(runBad.res.status, 200);
          assert.equal(runBad.rpc.result?.isError, true, `run_with_secrets must reject "${badCwd}" on Windows`);
          assert.match(runBad.rpc.result.content[0].text, /absolute path/i);

          const listBad = await mcpPost(
            srv.port,
            token,
            {
              jsonrpc: "2.0",
              id: 202,
              method: "tools/call",
              params: {
                name: "list_secrets",
                arguments: { names: ["HTTP_WIN_CWD"], cwd: badCwd },
              },
            },
            { "x-mcp-client": "codex" },
          );
          assert.equal(listBad.res.status, 200);
          assert.equal(listBad.rpc.result?.isError, true, `list_secrets must reject "${badCwd}" on Windows`);
          assert.match(listBad.rpc.result.content[0].text, /absolute path/i);
        }
      } finally {
        await vault.deleteSecret("HTTP_WIN_CWD");
      }
    }
  } finally {
    await srv.close();
  }
});

test("unidentified HTTP requests (missing or default X-Mcp-Client) never reuse or issue temporary grants", async () => {
  await vault.setSecret("HTTP_NO_CLIENT_GRANT", "no-client-grant-secret-55", {
    purpose: "unidentified grant isolation test",
    expiresAt: null,
    confirm: true,
  });
  // Seed grants for both empty client "" and "HTTP client" to prove neither is ever reused without identification.
  await vault.grantTemporaryAccess(["HTTP_NO_CLIENT_GRANT"], { client: "", cwd: HOME }, 15 * 60_000);
  await vault.grantTemporaryAccess(["HTTP_NO_CLIENT_GRANT"], { client: "HTTP client", cwd: HOME }, 15 * 60_000);

  const token = "no-client-grant-token";
  const srv = await startTestServer({ host: "127.0.0.1", port: 0, token });
  try {
    for (const extraHeaders of [{}, { "x-mcp-client": "default" }]) {
      const listRes = await mcpPost(
        srv.port,
        token,
        {
          jsonrpc: "2.0",
          id: 301,
          method: "tools/call",
          params: { name: "list_secrets", arguments: { names: ["HTTP_NO_CLIENT_GRANT"], cwd: HOME } },
        },
        extraHeaders,
      );
      assert.equal(listRes.res.status, 200);
      const listJson = JSON.parse(listRes.rpc.result.content[0].text);
      assert.equal(listJson.secrets[0].grantedForScope, false);
      assert.deepEqual(listJson.grantedForScope, []);

      const dryRes = await mcpPost(
        srv.port,
        token,
        {
          jsonrpc: "2.0",
          id: 302,
          method: "tools/call",
          params: {
            name: "run_with_secrets",
            arguments: {
              argv: [process.execPath, "-e", "console.log(1)"],
              secrets: ["HTTP_NO_CLIENT_GRANT"],
              cwd: HOME,
              dryRun: true,
            },
          },
        },
        extraHeaders,
      );
      assert.equal(dryRes.res.status, 200);
      const dryJson = JSON.parse(dryRes.rpc.result.content[0].text);
      assert.equal(dryJson.needsApproval, true);
      assert.deepEqual(dryJson.guardedSecrets, ["HTTP_NO_CLIENT_GRANT"]);
    }

    // Even if an approval prompt returns remember="15m", allowTemporaryGrants: false must not persist a grant.
    await vault.revokeTemporaryAccess("HTTP_NO_CLIENT_GRANT");
    const runRes = await runner.runCaptured({
      argv: [process.execPath, "-e", "console.log('ok')"],
      secrets: ["HTTP_NO_CLIENT_GRANT"],
      cwd: HOME,
      client: "HTTP client",
      allowTemporaryGrants: false,
      ask: async () => ({ status: "approved", always: false, remember: "15m" }),
    });
    assert.equal(runRes.exitCode, 0);
    const meta = await vault.getMeta("HTTP_NO_CLIENT_GRANT");
    assert.equal(meta.grants, undefined, "allowTemporaryGrants: false must not issue a temporary grant");
  } finally {
    await srv.close();
    await vault.deleteSecret("HTTP_NO_CLIENT_GRANT");
  }
});

test("notifications/cancelled aborts an in-flight HTTP run_with_secrets request", async () => {
  await vault.setSecret("HTTP_CANCEL_KEY", "cancel-secret-value-88", {
    purpose: "http cancel test",
    expiresAt: vault.expiryToDate("1h"),
    confirm: false,
  });

  const token = "cancel-notification-token";
  const srv = await startTestServer({ host: "127.0.0.1", port: 0, token });
  const startedMarker = join(ROOT, "http-cancel-started.txt");
  const lateMarker = join(ROOT, "http-cancel-late.txt");
  try {
    const script = [
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(startedMarker)}, 'started');`,
      `setTimeout(() => fs.writeFileSync(${JSON.stringify(lateMarker)}, 'late'), 2500);`,
    ].join(" ");

    const pending = mcpPost(
      srv.port,
      token,
      {
        jsonrpc: "2.0",
        id: 404,
        method: "tools/call",
        params: {
          name: "run_with_secrets",
          arguments: {
            argv: [process.execPath, "-e", script],
            secrets: ["HTTP_CANCEL_KEY"],
            cwd: HOME,
          },
        },
      },
      { "x-mcp-client": "codex" },
    ).catch((err) => ({ err }));

    // Wait until the child process has actually started.
    const deadline = Date.now() + 5000;
    while (!existsSync(startedMarker) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(existsSync(startedMarker), true, "child process should have started");

    // Send notifications/cancelled referencing requestId: 404.
    const cancelBody = JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 404, reason: "user cancelled" },
    });
    const cancelRes = await rawRequest({
      port: srv.port,
      method: "POST",
      path: "/mcp",
      headers: {
        host: `127.0.0.1:${srv.port}`,
        authorization: `Bearer ${token}`,
        "x-mcp-client": "codex",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "content-length": String(Buffer.byteLength(cancelBody)),
      },
      body: cancelBody,
    });
    assert.equal(cancelRes.status, 202);

    await pending;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.equal(existsSync(lateMarker), false, "cancelled child process must not continue running");
  } finally {
    await srv.close();
    await vault.deleteSecret("HTTP_CANCEL_KEY");
  }
});

test("notifications/cancelled isolates unidentified and cross-client/session requests with the same requestId", async () => {
  await vault.setSecret("HTTP_CANCEL_ISO_KEY", "cancel-iso-secret-value-99", {
    purpose: "http cancel isolation test",
    expiresAt: vault.expiryToDate("1h"),
    confirm: false,
  });

  const token = "cancel-isolation-token";
  const srv = await startTestServer({ host: "127.0.0.1", port: 0, token });
  const startedMarker = join(ROOT, "http-cancel-iso-started.txt");
  const doneMarker = join(ROOT, "http-cancel-iso-done.txt");
  const startedMarker2 = join(ROOT, "http-cancel-iso-started2.txt");
  const lateMarker2 = join(ROOT, "http-cancel-iso-late2.txt");
  try {
    const waitForFile = async (filePath, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (!existsSync(filePath) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(existsSync(filePath), true, `expected ${filePath} to exist`);
    };

    const sendCancel = (requestId, extraHeaders = {}) => {
      const cancelBody = JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId, reason: "test cancel" },
      });
      return rawRequest({
        port: srv.port,
        method: "POST",
        path: "/mcp",
        headers: {
          host: `127.0.0.1:${srv.port}`,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": String(Buffer.byteLength(cancelBody)),
          ...extraHeaders,
        },
        body: cancelBody,
      });
    };

    // 1. In-flight request from X-Mcp-Client: Claude Code with requestId: 1
    const script1 = [
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(startedMarker)}, 'started');`,
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(doneMarker)}, 'done'); console.log('completed'); }, 700);`,
    ].join(" ");

    const pending1 = mcpPost(
      srv.port,
      token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "run_with_secrets",
          arguments: {
            argv: [process.execPath, "-e", script1],
            secrets: ["HTTP_CANCEL_ISO_KEY"],
            cwd: HOME,
          },
        },
      },
      { "x-mcp-client": "Claude Code" },
    );

    await waitForFile(startedMarker);

    // Unidentified client (no X-Mcp-Client) sends cancel for requestId: 1 -> must NOT cancel Claude Code's request.
    const unidCancel = await sendCancel(1);
    assert.equal(unidCancel.status, 202);

    // Different client sends cancel for requestId: 1 -> must NOT cancel Claude Code's request.
    const otherCancel = await sendCancel(1, { "x-mcp-client": "Codex" });
    assert.equal(otherCancel.status, 202);

    const out1 = await pending1;
    assert.equal(out1.res.status, 200);
    const run1 = JSON.parse(out1.rpc.result.content[0].text);
    assert.equal(run1.exitCode, 0);
    assert.equal(run1.aborted, false);
    assert.equal(existsSync(doneMarker), true, "Claude Code request must complete unaffected by unidentified/other-client cancel");

    // 2. Same client (X-Mcp-Client: Claude Code) cancelling requestId: 1 still aborts normally.
    const script2 = [
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(startedMarker2)}, 'started');`,
      `setTimeout(() => fs.writeFileSync(${JSON.stringify(lateMarker2)}, 'late'), 2000);`,
    ].join(" ");

    const pending2 = mcpPost(
      srv.port,
      token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "run_with_secrets",
          arguments: {
            argv: [process.execPath, "-e", script2],
            secrets: ["HTTP_CANCEL_ISO_KEY"],
            cwd: HOME,
          },
        },
      },
      { "x-mcp-client": "Claude Code" },
    ).catch((err) => ({ err }));

    await waitForFile(startedMarker2);

    const sameCancel = await sendCancel(1, { "x-mcp-client": "Claude Code" });
    assert.equal(sameCancel.status, 202);

    await pending2;
    await new Promise((resolve) => setTimeout(resolve, 2300));
    assert.equal(existsSync(lateMarker2), false, "same-client cancel must abort the in-flight child process");
  } finally {
    await srv.close();
    await vault.deleteSecret("HTTP_CANCEL_ISO_KEY");
  }
});

test("probeHttpService reports reachable metadata while serve-http is running and unreachable after close", async () => {
  // Without an explicit port in a disposable side vault, probeHttpService skips probing the host service.
  const skipped = await probeHttpService();
  assert.equal(skipped.reachable, false);
  assert.equal(skipped.skipped, true);

  const token = "probe-healthz-token";
  const srv = await startTestServer({ host: "127.0.0.1", port: 0, token });
  try {
    const up = await probeHttpService({ port: srv.port });
    assert.equal(up.reachable, true);
    assert.equal(up.url, `http://127.0.0.1:${srv.port}/healthz`);
    assert.equal(up.version, VERSION);
    assert.equal(up.versionMismatch, false);
    assert.equal(up.hardened, process.execArgv.includes("--disable-sigusr1"));
    assert.equal(up.activeRequests, 0);
  } finally {
    await srv.close();
  }

  const down = await probeHttpService({ port: srv.port });
  assert.equal(down.reachable, false);
  assert.equal(down.url, `http://127.0.0.1:${srv.port}/healthz`);
});
