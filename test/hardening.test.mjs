// Each test here pins down something that went wrong before, or a promise the README makes.
// Where the cause was a whole class of input (encodings, interleavings), the test is a property
// checked over generated cases, not one example.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Any yes/no confirmation a test did not plan for is declined instead of opening a window on the desktop.
process.env.HUSHKEY_AUTO_ANSWER ??= "decline";

const ROOT = mkdtempSync(join(tmpdir(), "hushkey-hardening-"));
process.env.HUSHKEY_HOME = join(ROOT, "home");
mkdirSync(process.env.HUSHKEY_HOME, { recursive: true });
const CLI = "dist/src/cli.js";

const vault = await import("../dist/src/vault.js");
const runner = await import("../dist/src/runner.js");
const audit = await import("../dist/src/audit.js");
const { createScrubber, createStreamScrubber } = await import("../dist/src/scrub.js");

after(async () => {
  try {
    await vault.destroyVault();
  } catch {}
  rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const cli = (args, options = {}) =>
  spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, ...(options.env ?? {}) },
    input: options.input,
    encoding: "utf8",
    timeout: 60_000,
  });

// A small seeded generator so a failing case can be reproduced from the seed in the message.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const TOKEN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
const SYMBOLS = `${TOKEN}!@#$%^&*()<>/+=;:,.?~|\` \\"'`;
const pick = (random, alphabet, length) => Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
const wrap = (text, width) => text.replace(new RegExp(`(.{${width}})`, "g"), "$1\n");

test("what is piped to a command is shown for approval and kept in the log", async () => {
  await vault.setSecret("STDIN_KEY", "sk-live-ABCDEF0123456789xyz", { expiresAt: null, confirm: true });
  let seen;
  const script = "process.stdout.write('len ' + process.env.STDIN_KEY.length)";
  const result = await runner.runCaptured({
    argv: [process.execPath, "-"],
    stdin: script,
    secrets: ["STDIN_KEY"],
    cwd: ROOT,
    client: "test",
    ask: async (request) => {
      seen = request;
      return { status: "approved", always: false };
    },
  });
  assert.equal(result.stdout, "len 27");
  assert.equal(seen.stdin, script, "the approval request must carry the stdin text");
  const [entry] = audit.readActivity({ limit: 1 });
  assert.equal(entry.stdin, script);
  assert.match(entry.stdinSha256, /^[0-9a-f]{64}$/);
});

test("a value pasted into stdin is redacted in the log", async () => {
  await vault.updateSecret("STDIN_KEY", { confirm: false });
  await runner.runCaptured({ argv: [process.execPath, "-"], stdin: "// sk-live-ABCDEF0123456789xyz\n0", secrets: ["STDIN_KEY"], cwd: ROOT, client: "test" });
  const [entry] = audit.readActivity({ limit: 1 });
  assert.ok(!entry.stdin.includes("sk-live-ABCDEF0123456789xyz"));
  assert.match(entry.stdin, /\[hushkey:STDIN_KEY\]/);
});

test("the vault passphrase does not reach the command, and is redacted if printed", async () => {
  process.env.HUSHKEY_PASSPHRASE = "correct horse battery staple";
  try {
    const result = await runner.runCaptured({
      argv: [process.execPath, "-e", "console.log('pass=' + process.env.HUSHKEY_PASSPHRASE + ' echo=correct horse battery staple')"],
      secrets: ["STDIN_KEY"],
      cwd: ROOT,
      client: "test",
    });
    assert.equal(result.stdout.trim(), "pass=undefined echo=[hushkey:vault passphrase]");
  } finally {
    delete process.env.HUSHKEY_PASSPHRASE;
  }
});

test("variables that change which code runs or whom it trusts cannot be injected", () => {
  for (const name of ["PATH", "Path", "NODE_PATH", "GIT_SSH_COMMAND", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "NODE_TLS_REJECT_UNAUTHORIZED", "HUSHKEY_HOME", "HUSHKEY_AUTO_ANSWER", "NPM_CONFIG_SCRIPT_SHELL"]) {
    assert.throws(() => runner.parseBindings([`${name}=STDIN_KEY`]), /Refusing/, name);
  }
  assert.doesNotThrow(() => runner.parseBindings(["HTTPS_PROXY=STDIN_KEY", "NPM_TOKEN=STDIN_KEY"]));
});

test("a file binding is readable by the current user only", { skip: process.platform !== "win32" }, async () => {
  const probe =
    "const {execFileSync}=require('child_process');const {dirname}=require('path');const ps=(process.env.SystemRoot||'C:\\\\Windows')+'\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe';const env={};for(const [k,v] of Object.entries(process.env)){if(k.toUpperCase()!=='PSMODULEPATH')env[k]=v;}env.KEYDIR=dirname(process.env.KEYFILE);const script=\"$a=Get-Acl -LiteralPath $env:KEYFILE; $d=Get-Acl -LiteralPath $env:KEYDIR; @{dirProtected=$d.AreAccessRulesProtected;grants=@($a.Access|ForEach-Object{$_.IdentityReference.Value})}|ConvertTo-Json -Compress\";process.stdout.write(execFileSync(ps,['-NoProfile','-NonInteractive','-Command',script],{env,encoding:'utf8'}))";
  const result = await runner.runCaptured({ argv: [process.execPath, "-e", probe], secrets: ["KEYFILE=@STDIN_KEY"], cwd: ROOT, client: "test" });
  assert.equal(result.exitCode, 0, result.stderr);
  const parsed = JSON.parse(result.stdout.trim());
  assert.equal(parsed.dirProtected, true, `expected protected parent dir DACL, got: ${result.stdout}`);
  assert.equal(parsed.grants.length, 1, `expected a single grant, got: ${result.stdout}`);
});

test("an unlocked master key is wiped when its window ends, not when it is next asked for", async () => {
  const before = process.env.HUSHKEY_HELLO_MINUTES;
  process.env.HUSHKEY_HELLO_MINUTES = "0"; // floor of five seconds
  try {
    await vault.enablePassphraseLock("correct horse battery staple");
    assert.equal(vault.hasCachedKey(), true);
    await new Promise((resolve) => setTimeout(resolve, 5400));
    assert.equal(vault.hasCachedKey(), false, "nothing touched the vault, yet the key must be gone");
  } finally {
    await vault.disableLock("correct horse battery staple");
    if (before === undefined) delete process.env.HUSHKEY_HELLO_MINUTES;
    else process.env.HUSHKEY_HELLO_MINUTES = before;
  }
});

test("equal values are found by fingerprint without decrypting, across set, batch and import", async () => {
  await vault.setSecret("CF_MAIN", "same-value-123456", { expiresAt: null, confirm: true });
  const batch = await vault.setSecrets(
    [
      { name: "CF_ALIAS", value: "same-value-123456", expiresAt: null, group: "cloudflare" },
      { name: "CF_OTHER", value: "different-value-99", expiresAt: null, group: "cloudflare" },
    ],
    { overwrite: false },
  );
  assert.deepEqual(batch.duplicates, { CF_ALIAS: ["CF_MAIN"] });
  const list = await vault.listSecrets();
  const byName = Object.fromEntries(list.map((meta) => [meta.name, meta]));
  assert.deepEqual(byName.CF_MAIN.duplicateOf, ["CF_ALIAS"]);
  assert.deepEqual(byName.CF_ALIAS.duplicateOf, ["CF_MAIN"]);
  assert.equal(byName.CF_OTHER.duplicateOf, undefined);
  assert.equal(byName.CF_ALIAS.group, "cloudflare");
  assert.ok(!JSON.stringify(list).includes('"fp"'), "the fingerprint itself is never handed out");
  // Changing the value moves the fingerprint with it.
  await vault.updateSecret("CF_ALIAS", { value: "now-unique-value-1" });
  assert.equal((await vault.getMeta("CF_MAIN")).duplicateOf, undefined);
  // A dry run reports and writes nothing.
  const dry = await vault.setSecrets([{ name: "CF_NEW", value: "different-value-99", expiresAt: null }], { dryRun: true });
  assert.deepEqual(dry, { added: ["CF_NEW"], replaced: [], skipped: [], duplicates: { CF_NEW: ["CF_OTHER"] } });
  assert.equal(await vault.getMeta("CF_NEW"), undefined);
});

test("import-env stores a whole file in one process, never prints values, and keeps existing names unless told", async () => {
  const file = join(ROOT, "sample.env");
  writeFileSync(file, ['# comment', 'export IMPORT_A="quoted value # not a comment"', "IMPORT_B='single quoted'", "IMPORT_C=plain-value-123 # trailing", "CF_MAIN=would-overwrite", "EMPTY=", "_LEADING=x"].join("\n"));
  const dry = cli(["import-env", file, "--dry-run", "--group", "imported"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /IMPORT_A\s+add/);
  assert.match(dry.stdout, /CF_MAIN\s+skip/);
  assert.ok(!/quoted value|plain-value-123|would-overwrite/.test(dry.stdout + dry.stderr), "values must not be printed");
  assert.equal(await vault.getMeta("IMPORT_A"), undefined, "dry run writes nothing");
  const real = cli(["import-env", file, "--group", "imported"]);
  assert.equal(real.status, 0, real.stderr);
  assert.match(real.stdout, /Stored 3 secrets \(3 new, 0 replaced, 1 skipped\)/);
  assert.match(real.stdout, /_LEADING/);
  assert.equal(await vault.peekSecret("IMPORT_A"), "quoted value # not a comment");
  assert.equal(await vault.peekSecret("IMPORT_B"), "single quoted");
  assert.equal(await vault.peekSecret("IMPORT_C"), "plain-value-123");
  assert.equal(await vault.peekSecret("CF_MAIN"), "same-value-123456");
  const meta = await vault.getMeta("IMPORT_A");
  assert.equal(meta.expiresAt, null, "a batch import does not silently expire tomorrow");
  assert.equal(meta.confirm, true);
  assert.equal(meta.group, "imported");
  // Overwriting asks first; declined here, so nothing changes.
  const declined = cli(["import-env", file, "--overwrite", "--only", "CF_MAIN"]);
  assert.equal(declined.status, 1);
  assert.equal(await vault.peekSecret("CF_MAIN"), "same-value-123456");
});

test("set --stdin keeps the value until told otherwise, and overwriting or deleting asks first", async () => {
  const stored = cli(["set", "CLI_KEY", "--stdin"], { input: "v1-value-abcdef\n" });
  assert.equal(stored.status, 0, stored.stderr);
  assert.equal(stored.stdout.trim(), "Stored CLI_KEY.");
  assert.equal(cli(["set", "CLI_KEY", "--stdin", "--no-confirm"], { input: "v2\n" }).status, 1, "overwrite must be declined");
  assert.equal(await vault.peekSecret("CLI_KEY"), "v1-value-abcdef");
  assert.equal(cli(["rm", "CLI_KEY"]).status, 1);
  assert.equal(cli(["mv", "CLI_KEY", "CLI_RENAMED"]).status, 1);
  assert.ok(await vault.getMeta("CLI_KEY"));
  const yes = { env: { HUSHKEY_AUTO_ANSWER: "approve" } };
  assert.equal(cli(["mv", "CLI_KEY", "CLI_RENAMED"], yes).status, 0);
  assert.equal(cli(["rm", "CLI_RENAMED", "IMPORT_B"], yes).status, 0);
  assert.equal(await vault.getMeta("CLI_RENAMED"), undefined);
  assert.equal(await vault.getMeta("IMPORT_B"), undefined);
});

test("every command answers --help with its own usage", () => {
  for (const command of ["set", "ls", "rm", "mv", "run", "import-env", "export", "lock", "meta", "dupes"]) {
    const out = cli([command, "--help"]);
    assert.equal(out.status, 0, `${command}: ${out.stderr}`);
    assert.match(out.stdout, new RegExp(`^Usage\\n  hushkey ${command}\\b`), command);
  }
  assert.match(cli(["run", "-h"]).stdout, /Output is redacted/);
});

test("a secret past its lifetime leaves a line in the log when it is removed", async () => {
  await vault.setSecret("SHORT_LIVED", "abc12345", { expiresAt: new Date(Date.now() + 300).toISOString(), confirm: true });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(await vault.getMeta("SHORT_LIVED"), undefined);
  const expired = audit.readActivity({ name: "SHORT_LIVED" }).filter((entry) => entry.event === "expire");
  assert.equal(expired.length, 1);
});

test("pointing HUSHKEY_HOME at the real vault does not make it a side vault", () => {
  assert.equal(vault.isSideVault(), true);
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", "const v = await import('./dist/src/vault.js'); delete process.env.HUSHKEY_HOME; const real = v.dataDir(); process.env.HUSHKEY_HOME = real; console.log(v.isSideVault());"], { encoding: "utf8" });
  assert.equal(out.trim(), "false");
});

test("a damaged vault file says so and can be put back from the previous copy", async () => {
  const path = join(process.env.HUSHKEY_HOME, "vault.json");
  const good = readFileSync(path, "utf8");
  const count = (await vault.listSecrets()).length;
  await vault.setSecret("AFTER_PREV", "value-123456", { expiresAt: null }); // .prev now holds `good`
  writeFileSync(path, good.slice(0, Math.floor(good.length / 2)));
  await assert.rejects(vault.listSecrets(), /damaged.*hushkey recover/s);
  const out = cli(["recover"]);
  assert.equal(out.status, 0, out.stderr);
  assert.equal((await vault.listSecrets()).length, count);
});

test("processes writing at once neither lose a write nor fail on a lock file in mid-delete", { timeout: 120_000 }, async () => {
  const worker = join(ROOT, "worker.mjs");
  writeFileSync(
    worker,
    `const [id, count, t0] = process.argv.slice(2);
const vault = await import(${JSON.stringify(new URL("../dist/src/vault.js", import.meta.url).href)});
while (Date.now() < Number(t0)) {}
let failed = 0;
for (let i = 0; i < Number(count); i++) {
  try { await vault.setSecret("W" + id + "_" + i, "v-" + id + "-" + i, { expiresAt: null, confirm: false }); }
  catch (error) { failed++; process.stderr.write(error.message + "\\n"); }
}
process.exit(failed ? 3 : 0);`,
  );
  const round = (procs, writes, stale) =>
    new Promise((resolve) => {
      if (stale) {
        const lock = join(process.env.HUSHKEY_HOME, "vault.lock");
        writeFileSync(lock, "999999:deadbeefdeadbeef");
        const past = new Date(Date.now() - 2000);
        utimesSync(lock, past, past);
      }
      const t0 = Date.now() + 800;
      const errors = [];
      let left = procs;
      for (let k = 0; k < procs; k++) {
        const child = spawn(process.execPath, [worker, `${stale ? "S" : "C"}${k}`, String(writes), String(t0)], { stdio: ["ignore", "ignore", "pipe"] });
        child.stderr.on("data", (chunk) => errors.push(String(chunk).trim()));
        child.on("close", () => --left === 0 && resolve(errors));
      }
    });
  const present = async (prefix) => (await vault.listSecrets()).filter((meta) => meta.name.startsWith(prefix)).length;
  assert.deepEqual(await round(8, 20, false), [], "contended writes must not error");
  assert.equal(await present("WC"), 160);
  let errors = [];
  for (let trial = 0; trial < 12; trial++) errors = errors.concat(await round(8, 1, true));
  assert.deepEqual(errors, [], "taking over a dead process's lock must not error");
  assert.equal(await present("WS"), 8);
  assert.equal(existsSync(join(process.env.HUSHKEY_HOME, "vault.lock")), false);
});

// ---- Redaction properties ------------------------------------------------------------------

const ENCODERS = {
  raw: (s) => s,
  base64: (s) => Buffer.from(s).toString("base64"),
  "base64 of value+LF": (s) => Buffer.from(`${s}\n`).toString("base64"),
  "base64 wrapped at 76": (s) => wrap(Buffer.from(s).toString("base64"), 76),
  "base64 wrapped at 64 with CRLF": (s) => wrap(Buffer.from(s).toString("base64"), 64).replace(/\n/g, "\r\n"),
  hex: (s) => Buffer.from(s).toString("hex"),
  "hex with spaces": (s) => Buffer.from(s).toString("hex").replace(/(..)/g, "$1 ").trim(),
  "hex with colons": (s) => Buffer.from(s).toString("hex").replace(/(..)(?=.)/g, "$1:"),
  "percent-encoding": (s) => encodeURIComponent(s),
  "JSON string": (s) => JSON.stringify(s),
  "JSON ASCII-only (python json.dumps)": (s) => JSON.stringify(s).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`),
  "JSON HTML-safe (PowerShell 5.1)": (s) => JSON.stringify(s).replace(/[<>&']/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`),
  "JSON HTML-safe (Go)": (s) => JSON.stringify(s).replace(/[<>&]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`),
  "XML entities": (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"),
  "POSIX shell quoting": (s) => `'${s.replace(/'/g, "'\\''")}'`,
  "PowerShell quoting": (s) => `'${s.replace(/'/g, "''")}'`,
  "UTF-16LE read as UTF-8": (s) => Buffer.from(s, "utf16le").toString("utf8"),
  "terminal wrap at 80": (s) => wrap(s, 80),
};
const GENERATORS = {
  "api token": (random) => pick(random, TOKEN, 40),
  "long token": (random) => pick(random, TOKEN, 96),
  "password with symbols": (random) => pick(random, SYMBOLS, 20).replace(/^\s+|\s+$/g, "x"),
  "non-ASCII passphrase": (random) => `密码${pick(random, TOKEN, 10)}é钥匙ü`,
};

test("property: no common encoding of a secret survives redaction", () => {
  const failures = [];
  for (const [encoderName, encode] of Object.entries(ENCODERS)) {
    for (const [generatorName, make] of Object.entries(GENERATORS)) {
      if (encoderName === "UTF-16LE read as UTF-8" && generatorName === "non-ASCII passphrase") continue;
      for (let seed = 1; seed <= 60; seed++) {
        const secret = make(rng(seed * 7919 + encoderName.length));
        const encoded = encode(secret);
        const out = createScrubber(new Map([["S", secret]]))(`before ${encoded} after`);
        // Whatever is left between the markers must be at most a few stray characters of the encoding.
        const left = out.slice("before ".length, out.length - " after".length).replace(/\[hushkey:S\]/g, "");
        if (left.replace(/[\s\0'"]/g, "").length > 4) failures.push(`${encoderName} / ${generatorName} / seed ${seed}: ${JSON.stringify(left.slice(0, 60))}`);
      }
    }
  }
  assert.deepEqual(failures.slice(0, 5), [], `${failures.length} encodings leaked`);
});

test("property: the password inside a connection string is redacted when printed on its own", () => {
  for (let seed = 1; seed <= 50; seed++) {
    const password = pick(rng(seed), TOKEN, 18);
    const url = `postgres://app:${password}@db.internal:5432/prod`;
    assert.ok(!createScrubber(new Map([["DB", url]]))(`password authentication failed for ${password}`).includes(password), `seed ${seed}`);
  }
});

test("property: output cut into pieces anywhere is redacted exactly like the whole", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const random = rng(seed);
    const secret = pick(random, SYMBOLS, 12 + Math.floor(random() * 30)).replace(/^\s+|\s+$/g, "x");
    const text = `a ${secret} b ${wrap(Buffer.from(secret).toString("base64"), 16)} c ${secret.slice(0, 7)} d ${Buffer.from(secret).toString("hex").replace(/(..)/g, "$1 ")} e ${secret}`;
    const whole = createScrubber(new Map([["S", secret]]))(text);
    const stream = createStreamScrubber(new Map([["S", secret]]));
    let out = "";
    for (let at = 0; at < text.length; ) {
      const size = 1 + Math.floor(random() * 9);
      out += stream.push(text.slice(at, at + size));
      at += size;
    }
    out += stream.end();
    assert.equal(out, whole, `seed ${seed}`);
    assert.ok(!out.includes(secret), `seed ${seed}`);
  }
});

test("property: text that holds no secret comes back untouched", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const random = rng(seed);
    const secret = pick(random, TOKEN, 40);
    const text = `${pick(random, TOKEN, 300)}\nThe quick brown fox jumps over the lazy dog 0123456789 true false null\n${Buffer.from(pick(random, SYMBOLS, 200)).toString("base64")}`;
    assert.equal(createScrubber(new Map([["S", secret]]))(text), text, `seed ${seed}`);
  }
});

test("a megabyte of ordinary output is redacted in well under a second", () => {
  const secrets = new Map(Array.from({ length: 40 }, (_, i) => [`K${i}`, pick(rng(i + 1), TOKEN, 48)]));
  const big = "line of ordinary command output with nothing secret in it 0123456789\n".repeat(15000);
  const started = performance.now();
  const stream = createStreamScrubber(secrets);
  stream.push(big);
  stream.end();
  assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
});

test("a server started the way setup registers it cannot have its debugger switched on from outside", { skip: process.platform !== "win32" }, async () => {
  const { HARDEN_FLAG } = await import("../dist/src/clients.js");
  const start = (flags) => spawn(process.execPath, [...flags, "-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const hardened = start([HARDEN_FLAG]);
  const plain = start([]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.throws(() => process._debugProcess(hardened.pid), "the debugger of a hardened process must not start");
    assert.doesNotThrow(() => process._debugProcess(plain.pid), "control: without the flag it does start");
  } finally {
    hardened.kill();
    plain.kill();
  }
});

test("changes that destroy or disclose ask first; edits that can be undone do not", async () => {
  const guard = await import("../dist/src/guard.js");
  const actor = { client: "test" };
  await vault.setSecret("GUARDED_EDIT", "value-123456", { purpose: "p", expiresAt: vault.expiryToDate("7d"), confirm: false });
  // This process declines every window, so "approved" below means no window was needed.
  assert.equal((await guard.changeDetails("GUARDED_EDIT", { purpose: "q", group: "g", confirm: true }, actor)).decision, "approved");
  assert.equal((await guard.changeDetails("GUARDED_EDIT", { expires: "30d" }, actor)).decision, "approved", "a longer lifetime needs no click");
  const before = (await vault.getMeta("GUARDED_EDIT")).expiresAt;
  assert.equal((await guard.changeDetails("GUARDED_EDIT", { expires: "1h" }, actor)).decision, "declined", "a shorter lifetime is a delayed delete");
  assert.equal((await vault.getMeta("GUARDED_EDIT")).expiresAt, before);
  assert.equal((await guard.renameWithConsent("GUARDED_EDIT", "GUARDED_NEW", actor)).decision, "declined");
  assert.deepEqual(await guard.removeSecrets(["GUARDED_EDIT", "NOT_THERE"], actor), { decision: "declined", deleted: [], missing: ["NOT_THERE"] });
  assert.ok(await vault.getMeta("GUARDED_EDIT"));
  const denied = audit.readActivity({ name: "GUARDED_EDIT" }).filter((entry) => entry.event === "denied").map((entry) => entry.command);
  assert.deepEqual(denied.sort(), ["delete", "expires=1h", "rename to GUARDED_NEW"]);
});

test("the CLI and the MCP server reach delete, rename and edit only through the guard", () => {
  const strip = (file) => readFileSync(file, "utf8").replace(/\/\/.*$/gm, "");
  const raw = /\b(deleteSecret|deleteSecrets|renameSecret|updateSecret|saveSecretAtomic)\b/;
  assert.ok(!raw.test(strip("src/mcp.ts")), "src/mcp.ts must not use raw vault mutation primitives directly");
  assert.ok(!raw.test(strip("src/http-server.ts")), "src/http-server.ts must not use raw vault mutation primitives directly");
  assert.ok(!raw.test(strip("src/cli.ts")), "src/cli.ts must reach delete/rename/update only through guard.ts or manager.ts");
  assert.ok(raw.test(strip("src/manager.ts")), "src/manager.ts is the dedicated user-click Control Center boundary");
});

test("a search phrase the stored text does not contain word for word still finds the secret", () => {
  // Natural-language multi-word queries should match across secret names, purposes, and groups.
  const list = [
    { name: "CLOUDFLARE_API_TOKEN", purpose: "Cloudflare 主账号 API Token，供 Workers/R2/DNS 管理使用" },
    { name: "CF_STAGING_API_TOKEN", purpose: "Staging Cloudflare 账号的 API 令牌（R2 Storage Edit），media-assets 桶在这个账号上" },
    { name: "GCP_SERVICE_ACCOUNT", purpose: "GCP 服务账号 JSON，部署 Cloud Run 用" },
    { name: "VERCEL_TOKEN", purpose: "Vercel 部署令牌", group: "deploy" },
  ];
  const names = (query) => vault.searchSecrets(list, query).map((item) => item.name);
  assert.deepEqual(names("cloudflare"), ["CLOUDFLARE_API_TOKEN", "CF_STAGING_API_TOKEN"]);
  assert.deepEqual(names("Cloudflare main account token example-shop.com DNS")[0], "CLOUDFLARE_API_TOKEN");
  assert.deepEqual(names("cloudflare r2 media-assets"), ["CF_STAGING_API_TOKEN"]);
  assert.deepEqual(names("GCP service account"), ["GCP_SERVICE_ACCOUNT"]);
  assert.deepEqual(names("deploy"), ["VERCEL_TOKEN"]);
  assert.deepEqual(names("resend"), []);
  assert.equal(names("  ").length, 4);
});

test("hushkey import --overwrite --key asks before overwriting existing secrets", async () => {
  const { generatePqcKeypair, sealPqcBackup } = await import("../dist/src/pqc.js");
  await vault.setSecret("PQC_GUARD_TARGET", "original-secret-value", { expiresAt: null, confirm: true });
  const { publicBundle, privateBundle } = generatePqcKeypair();
  const keyFile = join(ROOT, "pqc-import-test.key.json");
  const backupFile = join(ROOT, "pqc-import-test.backup.json");
  writeFileSync(keyFile, JSON.stringify(privateBundle));
  const forged = sealPqcBackup(
    JSON.stringify({
      PQC_GUARD_TARGET: {
        value: "attacker-overwritten-value",
        expiresAt: null,
        confirm: false,
      },
    }),
    publicBundle,
  );
  writeFileSync(backupFile, forged);

  const declined = cli(["import", backupFile, "--overwrite", "--key", keyFile]);
  assert.equal(declined.status, 1, "PQC overwrite must decline when confirmation is refused");
  assert.equal(await vault.peekSecret("PQC_GUARD_TARGET"), "original-secret-value");
  assert.equal((await vault.getMeta("PQC_GUARD_TARGET")).confirm, true);

  const approved = cli(["import", backupFile, "--overwrite", "--key", keyFile], { env: { HUSHKEY_AUTO_ANSWER: "approve" } });
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(await vault.peekSecret("PQC_GUARD_TARGET"), "attacker-overwritten-value");
});

test("hushkey mv writes only one rename audit event", async () => {
  await vault.setSecret("MV_ONCE_SRC", "mv-once-value-123", { expiresAt: null, confirm: true });
  const before = audit.readActivity({ name: "MV_ONCE_DST" }).filter((e) => e.event === "rename").length;
  const res = cli(["mv", "MV_ONCE_SRC", "MV_ONCE_DST"], { env: { HUSHKEY_AUTO_ANSWER: "approve" } });
  assert.equal(res.status, 0, res.stderr);
  const after = audit.readActivity({ name: "MV_ONCE_DST" }).filter((e) => e.event === "rename").length;
  assert.equal(after - before, 1, "renameWithConsent already records rename; CLI must not duplicate it");
});

test("writeFilePrivate creates a file readable only by the current user", { skip: process.platform !== "win32" }, async () => {
  const { writeFilePrivate } = await import("../dist/src/fsx.js");
  const privatePath = join(ROOT, "private-out.json");
  writeFilePrivate(privatePath, '{"secret":"only-me"}');
  const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const psEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase() !== "PSMODULEPATH") psEnv[k] = v;
  }
  psEnv.HUSHKEY_PROBE_PATH = privatePath;
  const out = execFileSync(
    ps,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$a = Get-Acl -LiteralPath $env:HUSHKEY_PROBE_PATH; @{ protected = $a.AreAccessRulesProtected; grants = @($a.Access | ForEach-Object { $_.IdentityReference.Value }) } | ConvertTo-Json -Compress",
    ],
    { env: psEnv, encoding: "utf8", windowsHide: true },
  );
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.protected, true, `expected protected DACL, got:\n${out}`);
  assert.equal(parsed.grants.length, 1, `expected a single grant on private file, got:\n${out}`);
});
