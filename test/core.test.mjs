import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Any yes/no confirmation a test did not plan for is declined instead of opening a window on the desktop.
process.env.HUSHKEY_AUTO_ANSWER ??= "decline";

process.env.HUSHKEY_HOME = mkdtempSync(join(tmpdir(), "hushkey-test-"));
const vault = await import("../dist/src/vault.js");
const { createScrubber, createStreamScrubber } = await import("../dist/src/scrub.js");
const { runCaptured, parseBindings, displayArgv, createBoundedOutput } = await import("../dist/src/runner.js");
const { readActivity } = await import("../dist/src/audit.js");
const { formatClientName, parentProcessName, resolveClientName } = await import("../dist/src/clients.js");
const { spawn } = await import("node:child_process");
const { createCipheriv, hkdfSync, randomBytes, scryptSync } = await import("node:crypto");
const { existsSync } = await import("node:fs");
const { Entry } = await import("@napi-rs/keyring");

after(async () => {
  await vault.destroyVault();
  rmSync(process.env.HUSHKEY_HOME, { recursive: true, force: true });
});

const SECRET = "sk-test-Zx9!q&r=/+é漢";

test("normalizes names", () => {
  assert.equal(vault.normalizeName(" cf-token "), "CF_TOKEN");
  assert.equal(vault.normalizeName("open ai key"), "OPEN_AI_KEY");
  assert.throws(() => vault.normalizeName("9LIVES"));
  assert.throws(() => vault.normalizeName("a$b"));
});

test("stores, reveals, lists and deletes", async () => {
  await vault.setSecret("ALPHA", SECRET, { purpose: "test", expiresAt: vault.expiryToDate("1h") });
  const file = readFileSync(join(process.env.HUSHKEY_HOME, "vault.json"), "utf8");
  assert.ok(!file.includes("sk-test"), "value must not be stored in plaintext");
  assert.equal((await vault.revealSecrets(["ALPHA"])).get("ALPHA"), SECRET);
  const [meta] = await vault.listSecrets();
  assert.equal(meta.name, "ALPHA");
  assert.ok(meta.lastUsedAt);
  assert.ok(!("data" in meta));
  assert.equal(await vault.deleteSecret("ALPHA"), true);
  await assert.rejects(vault.revealSecrets(["ALPHA"]), /ALPHA/);
});

test("purges expired secrets", async () => {
  await vault.setSecret("OLD", "expired-value", { expiresAt: new Date(Date.now() - 1000).toISOString() });
  await vault.setSecret("KEEP", "kept-value", { expiresAt: null });
  assert.deepEqual((await vault.listSecrets()).map((s) => s.name), ["KEEP"]);
  await vault.deleteSecret("KEEP");
});

test("ciphertext is bound to its name, confirm flag and expiry, and rejects downgrade", async () => {
  const exp = vault.expiryToDate("1h");
  await vault.setSecret("ONE", "first-value", { expiresAt: exp, confirm: true });
  await vault.setSecret("TWO", "second-value", { expiresAt: null, confirm: true });
  const path = join(process.env.HUSHKEY_HOME, "vault.json");
  const original = readFileSync(path, "utf8");

  // Swapping ciphertext under another secret name fails.
  const swapped = JSON.parse(original);
  swapped.entries.TWO = { ...swapped.entries.ONE };
  writeFileSync(path, JSON.stringify(swapped));
  await assert.rejects(vault.revealSecrets(["TWO"]));

  // Flipping `confirm` in vault.json fails GCM authentication.
  const flipped = JSON.parse(original);
  flipped.entries.ONE.confirm = false;
  writeFileSync(path, JSON.stringify(flipped));
  await assert.rejects(vault.revealSecrets(["ONE"]));
  await assert.rejects(vault.peekSecret("ONE"));

  // Extending `expiresAt` in vault.json fails GCM authentication.
  const extended = JSON.parse(original);
  extended.entries.ONE.expiresAt = null;
  writeFileSync(path, JSON.stringify(extended));
  await assert.rejects(vault.revealSecrets(["ONE"]));

  // Stripping `aad` or `salt` to attempt a v1 downgrade still fails GCM authentication.
  const downgraded = JSON.parse(original);
  delete downgraded.entries.ONE.aad;
  delete downgraded.entries.ONE.salt;
  downgraded.entries.ONE.confirm = false;
  writeFileSync(path, JSON.stringify(downgraded));
  await assert.rejects(vault.revealSecrets(["ONE"]));

  // Tampering with `salt` fails GCM authentication (bound in both HKDF and AAD v3).
  const badSalt = JSON.parse(original);
  badSalt.entries.ONE.salt = randomBytes(32).toString("base64");
  writeFileSync(path, JSON.stringify(badSalt));
  await assert.rejects(vault.revealSecrets(["ONE"]));

  writeFileSync(path, original);
  assert.equal(await vault.peekSecret("ONE"), "first-value");
  await vault.deleteSecret("ONE");
  await vault.deleteSecret("TWO");
});

test("legacy v1 entries remain readable and upgrade transparently on use", async () => {
  await vault.setSecret("SEED", "seed", { expiresAt: null });
  const keyB64 = new Entry("hushkey", `vault-master-key:${process.env.HUSHKEY_HOME}`).getPassword();
  const key = Buffer.from(keyB64, "base64");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("LEGACY_KEY"));
  const data = Buffer.concat([cipher.update("legacy-secret-123", "utf8"), cipher.final()]);

  const path = join(process.env.HUSHKEY_HOME, "vault.json");
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  parsed.entries.LEGACY_KEY = {
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    expiresAt: null,
    confirm: true,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
  writeFileSync(path, JSON.stringify(parsed, null, 2));

  assert.equal(await vault.peekSecret("LEGACY_KEY"), "legacy-secret-123");
  assert.equal((await vault.revealSecrets(["LEGACY_KEY"])).get("LEGACY_KEY"), "legacy-secret-123");
  const upgraded = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(upgraded.version, 2);
  assert.equal(upgraded.crypto.suite, "cnsa2-sym-v1");
  assert.equal(upgraded.entries.LEGACY_KEY.aad, 3);
  assert.equal(typeof upgraded.entries.LEGACY_KEY.salt, "string");
  await vault.deleteSecret("SEED");
  await vault.deleteSecret("LEGACY_KEY");
});

test("recovers stale vault lock from a dead PID without waiting 10 seconds", async () => {
  const lock = join(process.env.HUSHKEY_HOME, "vault.lock");
  writeFileSync(lock, "99999999:deadlock");
  const past = new Date(Date.now() - 1000);
  utimesSync(lock, past, past);
  const start = Date.now();
  await vault.listSecrets();
  assert.ok(Date.now() - start < 1500, "dead-PID lock should be reclaimed immediately");
});

test("scrubs common encodings, Basic auth shifted base64, and avoids JSON line false positives", () => {
  const scrub = createScrubber(new Map([["K", SECRET]]));
  const b = Buffer.from(SECRET);
  for (const form of [
    SECRET,
    b.toString("base64"),
    b.toString("base64url"),
    b.toString("hex"),
    encodeURIComponent(SECRET),
    encodeURI(SECRET),
    JSON.stringify(SECRET),
  ]) {
    assert.ok(!scrub(`x ${form} y`).includes(form.replace(/"/g, "")), `leaked ${form}`);
  }
  // HTTP Basic auth & JSON blobs shift the secret by 0, 1, or 2 bytes before Base64 encoding.
  for (const prefix of ["u:", "ab:", "user:", '{"token":"']) {
    const encoded = Buffer.from(`${prefix}${SECRET}`).toString("base64");
    const out = scrub(`Authorization: Basic ${encoded}`);
    assert.match(out, /\[hushkey:K\]/, `missed shifted base64 with prefix ${prefix}`);
    assert.ok(!out.includes(encoded));
  }
  assert.equal(scrub("nothing here"), "nothing here");

  // Multi-line JSON credentials must not mask ordinary structural tokens like `true` or `null`.
  const jsonSecret = '{\n  "enabled": true,\n  "note": null,\n  "private_key": "super-secret-material-xyz"\n}';
  const jsonScrub = createScrubber(new Map([["JSON_CRED", jsonSecret]]));
  assert.equal(jsonScrub('status: true, data: null, leak: super-secret-material-xyz'), "status: true, data: null, leak: [hushkey:JSON_CRED]");
});

test("parses bindings and blocks dangerous runtime loader variables", () => {
  assert.deepEqual(parseBindings(["cf-token", "API_KEY=other", "KEY_FILE=@ssh key"]), [
    { envVar: "CF_TOKEN", name: "CF_TOKEN", file: false },
    { envVar: "API_KEY", name: "OTHER", file: false },
    { envVar: "KEY_FILE", name: "SSH_KEY", file: true },
  ]);
  assert.throws(() => parseBindings(["BAD-VAR=X"]));
  for (const dangerous of ["NODE_OPTIONS=X", "LD_PRELOAD=X", "BASH_ENV=X", "PYTHONSTARTUP=X", "NODE_OPTIONS"]) {
    assert.throws(() => parseBindings([dangerous]), /Refusing to inject/);
  }
});

for (const shell of ["pwsh", "powershell", "bash", "sh", "cmd"]) {
  test(`runs with ${shell} and redacts output`, { skip: process.platform !== "win32" }, async () => {
    // Windows cmd.exe built-in `echo` writes in the system ANSI code page (e.g. CP1252 on en-US runners)
    // and replaces non-ACP characters with `?` before stdout reaches hushkey; test all cmd metacharacters
    // (`!`, `&`, `|`, `=`, `/`, `+`) on cmd and full Unicode on UTF-8-capable shells.
    const value = shell === "cmd" ? "sk-test-Zx9!q&r=/+|%" : SECRET;
    await vault.setSecret("RUNNER", value, { expiresAt: vault.expiryToDate("1h"), confirm: false });
    try {
      const command = {
        pwsh: 'Write-Output "v=$env:TOKEN"; [Console]::Error.WriteLine($env:TOKEN.Length)',
        powershell: 'Write-Output "v=$env:TOKEN"',
        bash: 'echo "v=$TOKEN"; printf %s "$TOKEN" | base64',
        sh: 'echo "v=$TOKEN"',
        cmd: "echo v=!TOKEN!",
      }[shell];
      const result = await runCaptured({ command, secrets: ["TOKEN=RUNNER"], shell });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /v=\[hushkey:RUNNER\]/);
      assert.ok(!result.stdout.includes("sk-test"));
    } finally {
      await vault.deleteSecret("RUNNER");
    }
  });
}

test("secrets ask before use by default, and the setting can change", async () => {
  const meta = await vault.setSecret("ASKS", "asks-value", { expiresAt: null });
  assert.equal(meta.confirm, true);
  assert.equal((await vault.updateSecret("ASKS", { confirm: false })).confirm, false);
  assert.equal(await vault.peekSecret("ASKS"), "asks-value");
  assert.equal((await vault.getMeta("ASKS")).lastUsedAt, undefined, "peeking is not a use");
  await vault.deleteSecret("ASKS");
});

test("asks before running, honours refusal, scopes 15m grants to client+cwd, and remembers 'always'", async () => {
  await vault.setSecret("GUARDED", "guarded-value-123", { expiresAt: null });
  const dirA = join(process.env.HUSHKEY_HOME, "dir-a");
  const dirB = join(process.env.HUSHKEY_HOME, "dir-b");
  writeFileSync(join(process.env.HUSHKEY_HOME, ".keep"), "");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const seen = [];
  const refuse = async (request) => (seen.push(request), { status: "declined" });
  await assert.rejects(runCaptured({ command: "echo hi", secrets: ["ALIAS_VAR=GUARDED"], shell: "cmd", cwd: dirA, client: "Test", ask: refuse }), /declined/);
  assert.equal(seen[0].command, "echo hi");
  assert.equal(seen[0].client, "Test");
  assert.deepEqual(seen[0].secrets[0].envVars, ["ALIAS_VAR"]);

  // 15-minute grant applies only to the same client + working directory.
  const allow15m = async () => ({ status: "approved", always: false, remember: "15m" });
  assert.equal((await runCaptured({ command: "echo ok", secrets: ["GUARDED"], shell: "cmd", cwd: dirA, client: "Claude Code", ask: allow15m })).exitCode, 0);
  const mustNotAsk = async () => assert.fail("should reuse 15m grant for same client and cwd");
  assert.equal((await runCaptured({ command: "echo ok2", secrets: ["GUARDED"], shell: "cmd", cwd: dirA, client: "Claude Code", ask: mustNotAsk })).exitCode, 0);

  // Different client or different directory must prompt again.
  await assert.rejects(runCaptured({ command: "echo no", secrets: ["GUARDED"], shell: "cmd", cwd: dirA, client: "Codex", ask: refuse }), /declined/);
  await assert.rejects(runCaptured({ command: "echo no", secrets: ["GUARDED"], shell: "cmd", cwd: dirB, client: "Claude Code", ask: refuse }), /declined/);

  const always = async () => ({ status: "approved", always: true });
  assert.equal((await runCaptured({ command: "echo ok", secrets: ["GUARDED"], shell: "cmd", cwd: dirB, client: "Codex", ask: always })).exitCode, 0);
  assert.equal((await vault.getMeta("GUARDED")).confirm, false);
  const never = async () => assert.fail("should not ask again");
  assert.equal((await runCaptured({ command: "echo ok", secrets: ["GUARDED"], shell: "cmd", cwd: dirB, client: "Other", ask: never })).exitCode, 0);
  await vault.deleteSecret("GUARDED");
});

test("backups round-trip to another vault under a passphrase", async () => {
  const original = process.env.HUSHKEY_HOME;
  await vault.setSecret("CARRY", "carry-value", { purpose: "moves", expiresAt: null, confirm: false });
  await vault.setSecret("SHORT", "short-value", { expiresAt: vault.expiryToDate("1h") });
  const { file, count } = await vault.exportVault("correct horse battery");
  assert.equal(count, 2);
  assert.ok(!file.includes("carry-value"));

  process.env.HUSHKEY_HOME = mkdtempSync(join(tmpdir(), "hushkey-other-"));
  try {
    await assert.rejects(vault.importVault(file, "wrong horse"), vault.WrongPassphraseError);
    await vault.setSecret("SHORT", "already-here", { expiresAt: null });
    const first = await vault.importVault(file, "correct horse battery");
    assert.deepEqual(first, { added: ["CARRY"], replaced: [], skipped: ["SHORT"], invalid: [] });
    assert.equal(await vault.peekSecret("CARRY"), "carry-value");
    assert.equal((await vault.getMeta("CARRY")).confirm, false);
    assert.equal((await vault.getMeta("CARRY")).purpose, "moves");
    const second = await vault.importVault(file, "correct horse battery", { overwrite: true });
    assert.deepEqual(second.replaced.sort(), ["CARRY", "SHORT"]);
    assert.equal(await vault.peekSecret("SHORT"), "short-value");
    await vault.destroyVault();
    rmSync(process.env.HUSHKEY_HOME, { recursive: true, force: true });
  } finally {
    process.env.HUSHKEY_HOME = original;
  }
  await vault.deleteSecret("CARRY");
  await vault.deleteSecret("SHORT");
});

test("scrubs values split across output pieces, short values and CRLF copies", () => {
  const secrets = new Map([["MULTI", "alpha\nbravo"], ["TINY", "abc"], ["KEY", "sk-live-1234567890"]]);
  const stream = createStreamScrubber(secrets);
  const pieces = ["start alp", "ha\n", "bra", "vo; key=sk-li", "ve-12345", "67890 done; ab", "c"];
  const out = pieces.map((p) => stream.push(p)).join("") + stream.end();
  assert.equal(out, "start [hushkey:MULTI]; key=[hushkey:KEY] done; [hushkey:TINY]");
  const scrub = createScrubber(secrets);
  assert.equal(scrub("alpha\r\nbravo"), "[hushkey:MULTI]");
  assert.equal(scrub("ab and bc"), "ab and bc");
  // Text that only starts like a value is shown once it is clear it is not one.
  const s2 = createStreamScrubber(secrets);
  assert.equal(s2.push("sk-li") + s2.push("ght"), "sk-light");
});

test("the CLI redacts a multi-line value printed in two pieces", async () => {
  await vault.setSecret("MULTI", "alpha\nbravo", { expiresAt: null, confirm: false });
  const printer = "const v=process.env.MULTI;const p=v.indexOf('\\n')+1;process.stdout.write(v.slice(0,p));setTimeout(()=>process.stdout.write(v.slice(p)),150);";
  const stdout = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["dist/src/cli.js", "run", "MULTI", "--", process.execPath, "-e", printer], { stdio: ["ignore", "pipe", "inherit"] });
    let text = "";
    child.stdout.setEncoding("utf8").on("data", (c) => (text += c));
    child.on("error", reject).on("close", () => resolve(text));
  });
  assert.equal(stdout, "[hushkey:MULTI]");
  await vault.deleteSecret("MULTI");
});

test("shows argument lists without ambiguity", () => {
  assert.equal(displayArgv(["gh", "release", "list", "--limit=5"]), "gh release list --limit=5");
  assert.equal(displayArgv(["program.exe", "--value", '"literal"']), 'program.exe --value "\\"literal\\""');
  assert.equal(displayArgv(["echo", "two words", ""]), 'echo "two words" ""');
  assert.equal(displayArgv(["C:\\Tools\\x.exe"]), "C:\\Tools\\x.exe");
});

test("a timed-out command takes the processes it started down with it", { skip: process.platform !== "win32" }, async () => {
  await vault.setSecret("TREE", "tree-value-123", { expiresAt: null, confirm: false });
  const marker = join(process.env.HUSHKEY_HOME, "after-timeout.txt");
  const worker = join(process.env.HUSHKEY_HOME, "worker.mjs");
  writeFileSync(worker, `import {writeFileSync} from "node:fs"; setTimeout(() => writeFileSync(${JSON.stringify(marker)}, "still alive"), 2500);`);
  const quote = (v) => "'" + v.replaceAll("'", "''") + "'";
  const result = await runCaptured({ command: `& ${quote(process.execPath)} ${quote(worker)}`, secrets: ["TREE"], shell: "pwsh", timeoutSeconds: 1 });
  assert.equal(result.timedOut, true);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(existsSync(marker), false, "the child kept running after the timeout");
  await vault.deleteSecret("TREE");
});

test("imports only well-formed entries, and an odd confirm flag means ask", async () => {
  const backup = (entries) => {
    const salt = randomBytes(16), iv = randomBytes(12);
    const key = scryptSync("tampered passphrase", salt, 32, { N: 1024, r: 8, p: 1 });
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from("hushkey-export-v1"));
    const data = Buffer.concat([cipher.update(JSON.stringify(entries)), cipher.final()]);
    return JSON.stringify({ format: "hushkey-export", version: 1, kdf: { name: "scrypt", N: 1024, r: 8, p: 1, salt: salt.toString("base64") }, cipher: "aes-256-gcm", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") });
  };
  const result = await vault.importVault(
    backup({
      GOOD: { value: "good-value", expiresAt: null, confirm: 0, purpose: "ok", iv: "x", injected: true },
      BAD_DATE: { value: "v", expiresAt: "not-a-date", confirm: false },
      BAD_PURPOSE: { value: "v", expiresAt: null, purpose: { unexpected: true } },
      NO_VALUE: { expiresAt: null },
      "9BAD": { value: "v", expiresAt: null },
    }),
    "tampered passphrase",
  );
  assert.deepEqual(result.added, ["GOOD"]);
  assert.deepEqual(result.invalid.sort(), ["9BAD", "BAD_DATE", "BAD_PURPOSE", "NO_VALUE"]);
  const meta = await vault.getMeta("GOOD");
  assert.equal(meta.confirm, true);
  assert.equal(meta.purpose, "ok");
  assert.ok(!("injected" in meta));
  assert.equal(await vault.peekSecret("GOOD"), "good-value");
  await vault.deleteSecret("GOOD");
});

test("a file binding hands the command a private file and removes it afterwards", { skip: process.platform !== "win32" }, async () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nfile-bound-material-9f3\n-----END PRIVATE KEY-----";
  await vault.setSecret("PEM", pem, { expiresAt: null, confirm: false });
  const result = await runCaptured({ command: 'cat "$KEY_FILE"; wc -c < "$KEY_FILE"; printf "path=%s" "$KEY_FILE"', secrets: ["KEY_FILE=@PEM"], shell: "bash" });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(!result.stdout.includes("file-bound-material"), "file contents printed by the command are redacted");
  assert.match(result.stdout, /\[hushkey:PEM\]/);
  assert.match(result.stdout, new RegExp(String.raw`^\s*${Buffer.byteLength(pem) + 1}\s*$`, "m"), "multi-line values end with a newline in the file");
  const path = /path=(.+)$/.exec(result.stdout)[1].trim();
  assert.match(path, /hushkey-run-\d+-/);
  assert.equal(existsSync(path), false, "the file must be gone once the command ends");
  await vault.deleteSecret("PEM");
});

test("the activity log records runs, refusals and how each was approved, without values", async () => {
  await vault.setSecret("LOGGED", "logged-value-777", { expiresAt: null });
  const before = readActivity().length;
  const once = async () => ({ status: "approved", always: false });
  await runCaptured({ command: "echo logged-value-777 inline", secrets: ["LOGGED"], shell: "cmd", client: "Claude Code", ask: once });
  await assert.rejects(runCaptured({ command: "echo nope", secrets: ["LOGGED"], shell: "cmd", client: "Codex", ask: async () => ({ status: "timeout" }) }));
  const [denied, ran] = readActivity();
  assert.equal(readActivity().length, before + 2);
  assert.deepEqual([ran.event, ran.approval, ran.exitCode, ran.client, ran.shell], ["run", "once", 0, "Claude Code", "cmd"]);
  assert.deepEqual(ran.secrets, ["LOGGED"]);
  assert.equal(ran.command, "echo [hushkey:LOGGED] inline", "a value pasted into the command is redacted in the log");
  assert.deepEqual([denied.event, denied.approval, denied.command], ["denied", "timeout", "echo nope"]);
  assert.ok(!readFileSync(join(process.env.HUSHKEY_HOME, "activity.jsonl"), "utf8").includes("logged-value-777"));
  assert.equal(readActivity({ name: "ABSENT" }).length, 0);
  assert.equal(readActivity({ limit: 1 }).length, 1);
  await vault.deleteSecret("LOGGED");
});

test("renaming keeps the value and settings and refuses to overwrite", async () => {
  await vault.setSecret("OLD_NAME", "rename-value", { purpose: "moves", expiresAt: null, confirm: false });
  await vault.setSecret("TAKEN", "other", { expiresAt: null });
  await assert.rejects(vault.renameSecret("OLD_NAME", "TAKEN"), /already exists/);
  await assert.rejects(vault.renameSecret("MISSING", "X"), /Not stored/);
  const meta = await vault.renameSecret("OLD_NAME", "NEW_NAME");
  assert.deepEqual([meta.name, meta.purpose, meta.confirm], ["NEW_NAME", "moves", false]);
  assert.equal(await vault.peekSecret("NEW_NAME"), "rename-value");
  assert.equal(await vault.getMeta("OLD_NAME"), undefined);
  await vault.deleteSecret("NEW_NAME");
  await vault.deleteSecret("TAKEN");
});

test("cancelling stops the approval prompt and a running command", { skip: process.platform !== "win32" }, async () => {
  await vault.setSecret("CANCEL", "cancel-value-1", { expiresAt: null, confirm: false });
  const marker = join(process.env.HUSHKEY_HOME, "after-cancel.txt");
  const running = new AbortController();
  const started = Date.now();
  setTimeout(() => running.abort(), 400);
  await runCaptured({ command: `sleep 3; echo late > '${marker.replaceAll("\\", "/")}'`, secrets: ["CANCEL"], shell: "bash", signal: running.signal });
  assert.ok(Date.now() - started < 2500, "the command should end when cancelled, not run to completion");
  await new Promise((r) => setTimeout(r, 3000));
  assert.equal(existsSync(marker), false);

  await vault.updateSecret("CANCEL", { confirm: true });
  const asking = new AbortController();
  let seen;
  const ask = (request) => new Promise((resolve) => {
    seen = request.signal;
    request.signal.addEventListener("abort", () => resolve({ status: "cancelled" }));
    setTimeout(() => asking.abort(), 50);
  });
  await assert.rejects(runCaptured({ command: "echo hi", secrets: ["CANCEL"], shell: "cmd", signal: asking.signal, ask }), /cancelled/);
  assert.equal(seen, asking.signal);
  await vault.deleteSecret("CANCEL");
});

test("client names collapse to their family", () => {
  for (const [raw, shown] of [["claude-code", "Claude Code"], ["codex-mcp-client", "Codex"], ["grok-shell-hushkey", "Grok"], ["antigravity-client", "Antigravity"], ["Some-Tool-mcp-client", "Some-Tool"]]) {
    assert.equal(formatClientName(raw), shown);
  }
  assert.equal(formatClientName(undefined), undefined);
});

test("a client that reports only its SDK name is identified by its parent process", async () => {
  assert.equal(resolveClientName("rmcp", "devin.exe"), "Devin");
  assert.equal(resolveClientName("rmcp", "some-shell.exe"), "rmcp");
  assert.equal(resolveClientName("claude-code", "cmd.exe"), "Claude Code");
  assert.equal(resolveClientName(undefined, undefined), undefined);
  assert.match(await parentProcessName(), /\w/, "this test's own parent process has a name");
});

test("Windows Hello lock: the stored master key is useless without the gesture", async () => {
  const hello = await import("../dist/src/hello.js");
  const { createHmac } = await import("node:crypto");
  const calls = [];
  let answer = "ok";
  let deviceKey = "device-key-1";
  // Stands in for the Hello key: a keyed, repeatable signature over the challenge.
  hello.setHelloHelper(async (action, name, challenge) => {
    calls.push(action);
    if (action === "status" || action === "delete") return { status: "ok" };
    if (answer !== "ok") return { status: answer };
    return { status: "ok", signature: createHmac("sha256", deviceKey).update(name).update(challenge).digest("hex") };
  });
  const store = new Entry("hushkey", `vault-master-key:${process.env.HUSHKEY_HOME}`);
  try {
    await vault.setSecret("HELLO", "hello-guarded-value", { expiresAt: null, confirm: false });
    const plainKey = store.getPassword();

    answer = "cancelled";
    await assert.rejects(vault.enableHelloLock(), /cancelled/);
    assert.equal(store.getPassword(), plainKey, "a cancelled setup changes nothing");

    answer = "ok";
    calls.length = 0;
    await vault.enableHelloLock();
    assert.deepEqual(calls, ["status", "create", "sign"], "setup signs twice to prove the key repeats");
    assert.match(store.getPassword(), /^hello2\./);
    assert.ok(!store.getPassword().includes(plainKey));
    const st = vault.vaultStatus();
    assert.equal(st.hello, true);
    assert.equal(st.locked, true);
    assert.equal(st.lockMode, "hello-v2");

    // Listing needs no key; decrypting does, once per unlock window.
    vault.relock();
    calls.length = 0;
    assert.equal((await vault.listSecrets()).some((s) => s.name === "HELLO"), true);
    assert.deepEqual(calls, []);
    assert.equal(await vault.peekSecret("HELLO"), "hello-guarded-value");
    assert.equal((await vault.revealSecrets(["HELLO"])).get("HELLO"), "hello-guarded-value");
    assert.deepEqual(calls, ["sign"], "one gesture covers the uses that follow");

    vault.relock();
    answer = "cancelled";
    await assert.rejects(vault.peekSecret("HELLO"), /cancelled/);
    answer = "ok";
    deviceKey = "another-device";
    await assert.rejects(vault.peekSecret("HELLO"), /different key/);
    deviceKey = "device-key-1";

    await vault.disableHelloLock();
    assert.equal(store.getPassword(), plainKey, "unlocking restores the same master key");
    assert.equal(calls.at(-1), "delete");
    assert.equal(await vault.peekSecret("HELLO"), "hello-guarded-value");
  } finally {
    hello.setHelloHelper();
    await vault.deleteSecret("HELLO");
  }
});

test("Windows Hello lock refuses a key whose signatures do not repeat", async () => {
  const hello = await import("../dist/src/hello.js");
  let n = 0;
  hello.setHelloHelper(async (action) => (action === "status" || action === "delete" ? { status: "ok" } : { status: "ok", signature: `0${n++}` }));
  try {
    await vault.setSecret("HELLO2", "v", { expiresAt: null });
    await assert.rejects(vault.enableHelloLock(), /repeatable/);
    assert.equal(vault.vaultStatus().hello, false);
    assert.equal(await vault.peekSecret("HELLO2"), "v");
  } finally {
    hello.setHelloHelper();
    await vault.deleteSecret("HELLO2");
  }
});

test("v1 vault (both aad undefined and aad: 2) reads seamlessly and migrates atomically to v2", async () => {
  await vault.setSecret("V2_SEED", "seed-v2", { expiresAt: null });
  const keyB64 = new Entry("hushkey", `vault-master-key:${process.env.HUSHKEY_HOME}`).getPassword();
  const key = Buffer.from(keyB64, "base64");
  const now = "2026-01-15T00:00:00.000Z";

  // Build synthetic v1 vault.json containing both aad-less (v0.1) and aad: 2 (v0.4) entries.
  const iv1 = randomBytes(12);
  const c1 = createCipheriv("aes-256-gcm", key, iv1);
  c1.setAAD(Buffer.from("OLD_AAD1"));
  const d1 = Buffer.concat([c1.update("secret-v1-a", "utf8"), c1.final()]);

  const iv2 = randomBytes(12);
  const c2 = createCipheriv("aes-256-gcm", key, iv2);
  c2.setAAD(Buffer.from(JSON.stringify(["OLD_AAD2", false, null, null])));
  const d2 = Buffer.concat([c2.update("secret-v1-b", "utf8"), c2.final()]);

  const path = join(process.env.HUSHKEY_HOME, "vault.json");
  writeFileSync(
    path,
    JSON.stringify(
      {
        version: 1,
        entries: {
          OLD_AAD1: {
            purpose: "legacy v1 entry",
            createdAt: now,
            updatedAt: now,
            expiresAt: null,
            confirm: true,
            iv: iv1.toString("base64"),
            tag: c1.getAuthTag().toString("base64"),
            data: d1.toString("base64"),
          },
          OLD_AAD2: {
            purpose: "legacy aad2 entry",
            createdAt: now,
            updatedAt: now,
            expiresAt: null,
            confirm: false,
            aad: 2,
            iv: iv2.toString("base64"),
            tag: c2.getAuthTag().toString("base64"),
            data: d2.toString("base64"),
          },
        },
      },
      null,
      2,
    ),
  );

  try {
    const before = vault.vaultStatus();
    assert.equal(before.vaultVersion, 1);
    assert.equal(before.v1Entries, 2);
    assert.equal(before.v2Entries, 0);
    assert.equal(before.secrets, 2);

    assert.equal(await vault.peekSecret("OLD_AAD1"), "secret-v1-a");
    assert.equal(await vault.peekSecret("OLD_AAD2"), "secret-v1-b");

    const migrated = await vault.migrateVault();
    assert.deepEqual(migrated, { upgraded: 2, total: 2, fingerprinted: 0 });

    // Second migrateVault call is a no-op.
    const second = await vault.migrateVault();
    assert.deepEqual(second, { upgraded: 0, total: 2, fingerprinted: 0 });

    const after = vault.vaultStatus();
    assert.equal(after.vaultVersion, 2);
    assert.equal(after.v1Entries, 0);
    assert.equal(after.v2Entries, 2);
    assert.equal(after.cryptoSuite, "cnsa2-sym-v1");
    assert.equal(after.cipher, "aes-256-gcm");
    assert.equal(after.kdf, "hkdf-sha512");

    // Metadata and values are preserved unchanged.
    assert.equal(await vault.peekSecret("OLD_AAD1"), "secret-v1-a");
    assert.equal(await vault.peekSecret("OLD_AAD2"), "secret-v1-b");
    const meta1 = await vault.getMeta("OLD_AAD1");
    const meta2 = await vault.getMeta("OLD_AAD2");
    assert.equal(meta1.createdAt, now);
    assert.equal(meta1.updatedAt, now);
    assert.equal(meta1.purpose, "legacy v1 entry");
    assert.equal(meta1.confirm, true);
    assert.ok(!("salt" in meta1));
    assert.equal(meta2.confirm, false);
    assert.equal(meta2.purpose, "legacy aad2 entry");

    const raw = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(raw.version, 2);
    assert.deepEqual(raw.crypto, { suite: "cnsa2-sym-v1", cipher: "aes-256-gcm", kdf: "hkdf-sha512", hash: "sha512" });
    assert.notEqual(raw.entries.OLD_AAD1.salt, raw.entries.OLD_AAD2.salt);
  } finally {
    await vault.deleteSecret("OLD_AAD1");
    await vault.deleteSecret("OLD_AAD2");
    await vault.deleteSecret("V2_SEED");
  }
});

test("legacy hello1. wrapped master key remains readable and unlockable", async () => {
  const hello = await import("../dist/src/hello.js");
  const { createHmac } = await import("node:crypto");
  const deviceKey = "legacy-hello1-device-key";
  hello.setHelloHelper(async (action, name, challenge) => {
    if (action === "status" || action === "delete") return { status: "ok" };
    return { status: "ok", signature: createHmac("sha256", deviceKey).update(name).update(challenge).digest("hex") };
  });
  const store = new Entry("hushkey", `vault-master-key:${process.env.HUSHKEY_HOME}`);
  try {
    await vault.setSecret("LEGACY_HELLO", "hello1-value", { expiresAt: null });
    const plainKeyB64 = store.getPassword();
    const plainKey = Buffer.from(plainKeyB64, "base64");

    // Manually construct a v0.4 `hello1.` wrapped master key (HKDF-SHA-256 + "hushkey-hello-v1").
    const { createHash } = await import("node:crypto");
    const hName = `hushkey-vault-${createHash("sha256").update(process.env.HUSHKEY_HOME).digest("hex").slice(0, 12)}`;
    const challenge = randomBytes(32);
    const sig = createHmac("sha256", deviceKey).update(hName).update(challenge).digest("hex");
    const info = Buffer.from("hushkey-hello-v1");
    const wrapKey = Buffer.from(hkdfSync("sha256", Buffer.from(sig, "hex"), challenge, info, 32));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", wrapKey, iv);
    cipher.setAAD(info);
    const data = Buffer.concat([cipher.update(plainKey), cipher.final()]);
    const hello1Blob =
      "hello1." +
      Buffer.from(
        JSON.stringify({
          challenge: challenge.toString("base64"),
          iv: iv.toString("base64"),
          tag: cipher.getAuthTag().toString("base64"),
          data: data.toString("base64"),
        }),
      ).toString("base64url");

    store.setPassword(hello1Blob);
    vault.relock();

    const st = vault.vaultStatus();
    assert.equal(st.lockMode, "hello-v1");
    assert.equal(st.locked, true);
    assert.equal(st.hello, true);
    assert.equal(await vault.peekSecret("LEGACY_HELLO"), "hello1-value");

    await vault.disableLock();
    assert.equal(store.getPassword(), plainKeyB64);
    assert.equal(vault.vaultStatus().lockMode, "none");
  } finally {
    hello.setHelloHelper();
    vault.relock();
    await vault.deleteSecret("LEGACY_HELLO");
  }
});

test("post-quantum pq1. passphrase lock: lock, unlock, relock, env provider, and disableLock", async () => {
  const store = new Entry("hushkey", `vault-master-key:${process.env.HUSHKEY_HOME}`);
  try {
    await vault.setSecret("PQ_SECRET", "quantum-safe-value", { expiresAt: null });
    const plainKey = store.getPassword();

    await assert.rejects(vault.enablePassphraseLock("short"), /at least 8/);
    await vault.enablePassphraseLock("correct horse battery staple");

    assert.match(store.getPassword(), /^pq1\./);
    assert.ok(!store.getPassword().includes(plainKey));
    const st = vault.vaultStatus();
    assert.equal(st.lockMode, "passphrase");
    assert.equal(st.locked, true);
    assert.equal(st.hello, false);
    assert.equal(vault.vaultLocked(), true);
    assert.equal(vault.helloLocked(), false);

    // Double locking is refused.
    await assert.rejects(vault.enablePassphraseLock("another valid passphrase"), /already locked/);

    // Relock drops and zeroizes the cached key; unlocking via custom provider works once per window.
    vault.relock();
    let prompts = 0;
    vault.setPassphraseProvider(async () => {
      prompts++;
      return "wrong passphrase here";
    });
    await assert.rejects(vault.peekSecret("PQ_SECRET"), /passphrase/i);
    assert.equal(prompts, 1);

    vault.setPassphraseProvider(async () => {
      prompts++;
      return "correct horse battery staple";
    });
    assert.equal(await vault.peekSecret("PQ_SECRET"), "quantum-safe-value");
    assert.equal((await vault.revealSecrets(["PQ_SECRET"])).get("PQ_SECRET"), "quantum-safe-value");
    assert.equal(prompts, 2, "cached unlock covers subsequent reads");

    // Relock again and unlock via HUSHKEY_PASSPHRASE env var.
    vault.relock();
    vault.setPassphraseProvider(undefined);
    process.env.HUSHKEY_PASSPHRASE = "correct horse battery staple";
    assert.equal(await vault.peekSecret("PQ_SECRET"), "quantum-safe-value");

    // Disable lock with explicit wrong passphrase fails, right passphrase restores raw key.
    await assert.rejects(vault.disableLock("wrong passphrase here"), /passphrase/i);
    await vault.disableLock("correct horse battery staple");
    assert.equal(store.getPassword(), plainKey);
    assert.equal(vault.vaultStatus().lockMode, "none");
    assert.equal(vault.vaultLocked(), false);
  } finally {
    delete process.env.HUSHKEY_PASSPHRASE;
    vault.setPassphraseProvider(undefined);
    vault.relock();
    await vault.deleteSecret("PQ_SECRET");
  }
});

test("post-quantum hybrid1. lock combines Windows Hello and Argon2id passphrase", async () => {
  const hello = await import("../dist/src/hello.js");
  const { createHmac } = await import("node:crypto");
  const calls = [];
  let deviceKey = "hybrid-device-key-1";
  hello.setHelloHelper(async (action, name, challenge) => {
    calls.push(action);
    if (action === "status" || action === "delete") return { status: "ok" };
    return { status: "ok", signature: createHmac("sha256", deviceKey).update(name).update(challenge).digest("hex") };
  });
  const store = new Entry("hushkey", `vault-master-key:${process.env.HUSHKEY_HOME}`);
  try {
    await vault.setSecret("HYBRID_SECRET", "dual-protected-value", { expiresAt: null });
    const plainKey = store.getPassword();

    await assert.rejects(vault.enableHybridLock("short"), /at least 8/);
    calls.length = 0;
    await vault.enableHybridLock("hybrid-passphrase-1234");
    assert.deepEqual(calls, ["status", "create", "sign"]);
    assert.match(store.getPassword(), /^hybrid1\./);
    assert.ok(!store.getPassword().includes(plainKey));

    const st = vault.vaultStatus();
    assert.equal(st.lockMode, "hybrid");
    assert.equal(st.locked, true);
    assert.equal(st.hello, true);

    // Wrong passphrase fails even with right Hello key.
    vault.relock();
    vault.setPassphraseProvider(async () => "wrong-hybrid-passphrase");
    await assert.rejects(vault.peekSecret("HYBRID_SECRET"));

    // Wrong Hello key fails even with right passphrase.
    vault.relock();
    deviceKey = "different-device-key";
    vault.setPassphraseProvider(async () => "hybrid-passphrase-1234");
    await assert.rejects(vault.peekSecret("HYBRID_SECRET"));

    // Both right succeeds.
    deviceKey = "hybrid-device-key-1";
    calls.length = 0;
    assert.equal(await vault.peekSecret("HYBRID_SECRET"), "dual-protected-value");
    assert.equal((await vault.revealSecrets(["HYBRID_SECRET"])).get("HYBRID_SECRET"), "dual-protected-value");
    assert.deepEqual(calls, ["sign"], "cached unlock avoids second Hello prompt");

    await vault.disableLock("hybrid-passphrase-1234");
    assert.equal(store.getPassword(), plainKey);
    assert.equal(calls.at(-1), "delete");
    assert.equal(vault.vaultStatus().lockMode, "none");
  } finally {
    hello.setHelloHelper();
    vault.setPassphraseProvider(undefined);
    vault.relock();
    await vault.deleteSecret("HYBRID_SECRET");
  }
});

test("v2 Argon2id backups bind full header in AAD and reject tampered cipher/kdf/params", async () => {
  await vault.setSecret("ARGON_BK", "argon-backup-value", { purpose: "pqc-v2", expiresAt: null });
  try {
    const { file, count } = await vault.exportVault("strong-argon2id-pass");
    assert.equal(count, 1);
    const parsed = JSON.parse(file);
    assert.equal(parsed.format, "hushkey-export");
    assert.equal(parsed.version, 2);
    assert.equal(parsed.mode, "passphrase");
    assert.equal(parsed.suite, "cnsa2-sym-v1");
    assert.equal(parsed.kdf.name, "argon2id");
    assert.equal(parsed.cipher, "aes-256-gcm");
    assert.equal(Buffer.from(parsed.kdf.salt, "base64").length, 32);

    const info = vault.inspectBackup(file);
    assert.deepEqual(info, { version: 2, mode: "passphrase", suite: "cnsa2-sym-v1", signed: false });

    // Tampering cipher / kdf / suite / DoS memory cap is rejected strictly.
    await assert.rejects(vault.importVault(JSON.stringify({ ...parsed, cipher: "aes-256-cbc" }), "strong-argon2id-pass"), /cipher/i);
    await assert.rejects(vault.importVault(JSON.stringify({ ...parsed, kdf: { ...parsed.kdf, name: "scrypt" } }), "strong-argon2id-pass"), /KDF/i);
    await assert.rejects(vault.importVault(JSON.stringify({ ...parsed, suite: "other" }), "strong-argon2id-pass"), /suite/i);
    await assert.rejects(
      vault.importVault(JSON.stringify({ ...parsed, kdf: { ...parsed.kdf, memory: 9999999 } }), "strong-argon2id-pass"),
      (err) => !(err instanceof vault.WrongPassphraseError),
    );

    // Tampering KDF passes breaks canonical AAD / derived key.
    await assert.rejects(
      vault.importVault(JSON.stringify({ ...parsed, kdf: { ...parsed.kdf, passes: parsed.kdf.passes + 1 } }), "strong-argon2id-pass"),
      vault.WrongPassphraseError,
    );

    // Truncated GCM authentication tag (4/8/12 bytes), invalid IV length, and oversized salt (>64B) are rejected strictly.
    for (const tagBytes of [4, 8, 12]) {
      const truncTag = Buffer.from(parsed.tag, "base64").subarray(0, tagBytes).toString("base64");
      await assert.rejects(
        vault.importVault(JSON.stringify({ ...parsed, tag: truncTag }), "strong-argon2id-pass"),
        /tag length/i,
      );
    }
    await assert.rejects(
      vault.importVault(JSON.stringify({ ...parsed, iv: randomBytes(16).toString("base64") }), "strong-argon2id-pass"),
      /IV|tag length/i,
    );
    await assert.rejects(
      vault.importVault(
        JSON.stringify({ ...parsed, kdf: { ...parsed.kdf, salt: randomBytes(900).toString("base64") } }),
        "strong-argon2id-pass",
      ),
      /Invalid backup salt/i,
    );

    // Legacy v1 strict cipher / kdf / truncated tag rejection.
    const v1Salt = randomBytes(16);
    const v1Iv = randomBytes(12);
    const v1Key = scryptSync("v1-pass", v1Salt, 32, { N: 1024, r: 8, p: 1 });
    const v1Cipher = createCipheriv("aes-256-gcm", v1Key, v1Iv);
    v1Cipher.setAAD(Buffer.from("hushkey-export-v1"));
    const v1Data = Buffer.concat([v1Cipher.update(JSON.stringify({ A: { value: "x", expiresAt: null } })), v1Cipher.final()]);
    const v1Tag = v1Cipher.getAuthTag();
    const badV1TruncTag = JSON.stringify({
      format: "hushkey-export",
      version: 1,
      kdf: { name: "scrypt", N: 1024, r: 8, p: 1, salt: v1Salt.toString("base64") },
      cipher: "aes-256-gcm",
      iv: v1Iv.toString("base64"),
      tag: v1Tag.subarray(0, 4).toString("base64"),
      data: v1Data.toString("base64"),
    });
    await assert.rejects(vault.importVault(badV1TruncTag, "v1-pass"), /tag length/i);

    const badV1Cipher = JSON.stringify({
      format: "hushkey-export",
      version: 1,
      kdf: { name: "scrypt", N: 1024, r: 8, p: 1, salt: randomBytes(16).toString("base64") },
      cipher: "aes-128-ecb",
      iv: randomBytes(12).toString("base64"),
      tag: randomBytes(16).toString("base64"),
      data: "",
    });
    await assert.rejects(vault.importVault(badV1Cipher, "x"), /cipher/i);

    const badV1Kdf = JSON.stringify({
      format: "hushkey-export",
      version: 1,
      kdf: { name: "pbkdf2", N: 1024, r: 8, p: 1, salt: randomBytes(16).toString("base64") },
      cipher: "aes-256-gcm",
      iv: randomBytes(12).toString("base64"),
      tag: randomBytes(16).toString("base64"),
      data: "",
    });
    await assert.rejects(vault.importVault(badV1Kdf, "x"), /KDF/i);
  } finally {
    await vault.deleteSecret("ARGON_BK");
  }
});

test("vault unseal rejects truncated GCM authentication tags and non-12-byte IVs (v1 and v2)", async () => {
  await vault.setSecret("TAG_TEST", "strict-16-byte-tag", { expiresAt: null });
  const path = join(process.env.HUSHKEY_HOME, "vault.json");
  const original = readFileSync(path, "utf8");
  try {
    for (const tagBytes of [4, 8, 12]) {
      const mutated = JSON.parse(original);
      mutated.entries.TAG_TEST.tag = Buffer.from(mutated.entries.TAG_TEST.tag, "base64").subarray(0, tagBytes).toString("base64");
      writeFileSync(path, JSON.stringify(mutated));
      await assert.rejects(vault.peekSecret("TAG_TEST"), /tag length/i);
    }
    const badIv = JSON.parse(original);
    badIv.entries.TAG_TEST.iv = randomBytes(16).toString("base64");
    writeFileSync(path, JSON.stringify(badIv));
    await assert.rejects(vault.peekSecret("TAG_TEST"), /IV length/i);

    // Also verify a legacy v1 entry with a 4-byte truncated tag is rejected.
    const keyB64 = new Entry("hushkey", `vault-master-key:${process.env.HUSHKEY_HOME}`).getPassword();
    const key = Buffer.from(keyB64, "base64");
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv);
    c.setAAD(Buffer.from("LEGACY_TRUNC"));
    const data = Buffer.concat([c.update("legacy-val", "utf8"), c.final()]);
    const legacy = JSON.parse(original);
    legacy.entries.LEGACY_TRUNC = {
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expiresAt: null,
      confirm: true,
      iv: iv.toString("base64"),
      tag: c.getAuthTag().subarray(0, 4).toString("base64"),
      data: data.toString("base64"),
    };
    writeFileSync(path, JSON.stringify(legacy));
    await assert.rejects(vault.peekSecret("LEGACY_TRUNC"), /tag length/i);
  } finally {
    writeFileSync(path, original);
    await vault.deleteSecret("TAG_TEST");
  }
});

test("ML-KEM-1024 + ML-DSA-87 post-quantum backup export, inspect, verify, and import", async () => {
  const { generatePqcKeypair } = await import("../dist/src/pqc.js");
  const recipient = generatePqcKeypair();
  const signer = generatePqcKeypair();
  const other = generatePqcKeypair();
  const originalHome = process.env.HUSHKEY_HOME;

  await vault.setSecret("PQC_API", "ml-kem-1024-secret", { purpose: "cnsa2 backup", expiresAt: null, confirm: false });
  try {
    const signedExport = await vault.exportVaultPqc(recipient.publicBundle, signer.privateBundle);
    assert.equal(signedExport.count, 1);
    assert.ok(!signedExport.file.includes("ml-kem-1024-secret"));

    const info = vault.inspectBackup(signedExport.file);
    assert.equal(info.version, 2);
    assert.equal(info.mode, "ml-kem-1024");
    assert.equal(info.suite, "cnsa2-pqc-v1");
    assert.equal(info.signed, true);
    assert.equal(info.recipientFingerprint, recipient.publicBundle.fingerprint);
    assert.equal(info.signerFingerprint, signer.publicBundle.fingerprint);

    const unsignedExport = await vault.exportVaultPqc(recipient.publicBundle);
    assert.equal(vault.inspectBackup(unsignedExport.file).signed, false);

    // Passing a PQC backup to passphrase importVault gives a clear error.
    await assert.rejects(vault.importVault(signedExport.file, "any-passphrase"), /ML-KEM-1024/);

    process.env.HUSHKEY_HOME = mkdtempSync(join(tmpdir(), "hushkey-pqc-dest-"));
    try {
      // Wrong recipient private key fails.
      await assert.rejects(vault.importVaultPqc(signedExport.file, other.privateBundle));
      // Wrong signer public key fails closed.
      await assert.rejects(vault.importVaultPqc(signedExport.file, recipient.privateBundle, { verifySigner: other.publicBundle }));
      // Requiring verification on unsigned backup fails closed.
      await assert.rejects(vault.importVaultPqc(unsignedExport.file, recipient.privateBundle, { verifySigner: signer.publicBundle }));

      // Valid recipient + signer verification succeeds.
      const res = await vault.importVaultPqc(signedExport.file, recipient.privateBundle, { verifySigner: signer.publicBundle });
      assert.deepEqual(res.added, ["PQC_API"]);
      assert.equal(res.verifiedSigner, signer.publicBundle.fingerprint);
      assert.equal(await vault.peekSecret("PQC_API"), "ml-kem-1024-secret");
      assert.equal((await vault.getMeta("PQC_API")).confirm, false);

      await vault.destroyVault();
      rmSync(process.env.HUSHKEY_HOME, { recursive: true, force: true });
    } finally {
      process.env.HUSHKEY_HOME = originalHome;
    }
  } finally {
    await vault.deleteSecret("PQC_API");
  }
});

test("dumpSecrets returns sorted live entries, excludes expired, leaves lastUsedAt untouched, and requires unlock when locked", async () => {
  await vault.setSecret("ZETA_KEY", "zeta-value", { purpose: "last", expiresAt: null, confirm: false });
  await vault.setSecret("ALPHA_KEY", "alpha-value", { purpose: "first", expiresAt: vault.expiryToDate("1h"), confirm: true });
  await vault.setSecret("PEM_DUMP", "-----BEGIN KEY-----\nabc\n-----END KEY-----", { purpose: "multi", expiresAt: null });
  await vault.setSecret("EXPIRED_DUMP", "gone-value", { expiresAt: new Date(Date.now() - 1000).toISOString() });

  try {
    const dumped = await vault.dumpSecrets();
    assert.deepEqual(
      dumped.map((s) => s.name),
      ["ALPHA_KEY", "PEM_DUMP", "ZETA_KEY"],
    );
    assert.equal(dumped[0].value, "alpha-value");
    assert.equal(dumped[0].purpose, "first");
    assert.equal(dumped[0].confirm, true);
    assert.equal(dumped[0].lastUsedAt, undefined, "dumpSecrets must not stamp lastUsedAt");
    assert.equal(dumped[1].value, "-----BEGIN KEY-----\nabc\n-----END KEY-----");
    assert.equal(dumped[2].value, "zeta-value");
    assert.equal(dumped[2].confirm, false);
    assert.ok(!("data" in dumped[0]) && !("iv" in dumped[0]) && !("tag" in dumped[0]) && !("salt" in dumped[0]));

    // Expired secret was purged and lastUsedAt remains unset on disk.
    const metas = await vault.listSecrets();
    assert.deepEqual(
      metas.map((m) => m.name),
      ["ALPHA_KEY", "PEM_DUMP", "ZETA_KEY"],
    );
    for (const m of metas) assert.equal(m.lastUsedAt, undefined);

    // Locked vault requires unlocking before dumpSecrets can decrypt.
    await vault.enablePassphraseLock("dump-lock-passphrase");
    vault.relock();
    vault.setPassphraseProvider(async () => undefined);
    await assert.rejects(vault.dumpSecrets(), /cancelled|locked/i);

    vault.setPassphraseProvider(async () => "dump-lock-passphrase");
    const afterUnlock = await vault.dumpSecrets();
    assert.deepEqual(
      afterUnlock.map((s) => [s.name, s.value]),
      [
        ["ALPHA_KEY", "alpha-value"],
        ["PEM_DUMP", "-----BEGIN KEY-----\nabc\n-----END KEY-----"],
        ["ZETA_KEY", "zeta-value"],
      ],
    );

    await vault.disableLock("dump-lock-passphrase");
  } finally {
    vault.setPassphraseProvider(undefined);
    vault.relock();
    await vault.deleteSecret("ZETA_KEY");
    await vault.deleteSecret("ALPHA_KEY");
    await vault.deleteSecret("PEM_DUMP");
    await vault.deleteSecret("EXPIRED_DUMP");
  }
});

test("CLI get/dump validate arguments, missing secrets, empty vault, and overwrite guard before opening any dialog", async () => {
  const isoHome = mkdtempSync(join(tmpdir(), "hushkey-cli-reveal-"));
  const runCli = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["dist/src/cli.js", ...args], {
        env: { ...process.env, HUSHKEY_HOME: isoHome },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
      child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
      child.on("error", reject).on("close", (code) => resolve({ code, stdout, stderr }));
    });
  try {
    // Missing secret fails immediately before any dialog.
    const missing = await runCli(["get", "NO_SUCH_SECRET"]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Not stored or expired: NO_SUCH_SECRET/);

    // Empty vault dump prints message and exits 0 without dialog.
    const emptyDump = await runCli(["dump"]);
    assert.equal(emptyDump.code, 0);
    assert.match(emptyDump.stdout, /No secrets stored\./);

    // Invalid format fails immediately.
    const badFmt = await runCli(["dump", "--format", "yaml"]);
    assert.equal(badFmt.code, 1);
    assert.match(badFmt.stderr, /--format must be one of table, json, env/);

    // Existing output file without --force refuses overwrite before dialog.
    const existing = join(isoHome, "existing.env");
    writeFileSync(existing, "KEEP=1\n");
    const refuseOverwrite = await runCli(["dump", "--format", "env", "--out", existing]);
    assert.equal(refuseOverwrite.code, 1);
    assert.match(refuseOverwrite.stderr, /already exists/);
    assert.equal(readFileSync(existing, "utf8"), "KEEP=1\n");
  } finally {
    rmSync(isoHome, { recursive: true, force: true });
  }
});

test("multi-slot allows: concurrent scopes, 1h tier, AAD v3 tamper/reorder rejection, revoke, 16-slot cap, and legacy single allow migration", async () => {
  const { mkdirSync } = await import("node:fs");
  const dirA = join(process.env.HUSHKEY_HOME, "slot-a");
  const dirB = join(process.env.HUSHKEY_HOME, "slot-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  await vault.setSecret("MULTI_SLOT", "multi-slot-secret", { client: "antigravity-client", expiresAt: null, confirm: true });
  const path = join(process.env.HUSHKEY_HOME, "vault.json");
  try {
    // Client name is normalized in SecretMeta.
    assert.equal((await vault.getMeta("MULTI_SLOT")).client, "Antigravity");

    // Grant 3 distinct (client, cwd) scopes without evicting each other.
    await vault.grantTemporaryAccess(["MULTI_SLOT"], { client: "Claude Code", cwd: dirA }, 15 * 60_000);
    await vault.grantTemporaryAccess(["MULTI_SLOT"], { client: "Codex", cwd: dirA }, 60 * 60_000);
    await vault.grantTemporaryAccess(["MULTI_SLOT"], { client: "Claude Code", cwd: dirB }, 15 * 60_000);

    assert.equal(await vault.hasTemporaryAccess("MULTI_SLOT", { client: "Claude Code", cwd: dirA }), true);
    assert.equal(await vault.hasTemporaryAccess("MULTI_SLOT", { client: "Codex", cwd: dirA }), true);
    assert.equal(await vault.hasTemporaryAccess("MULTI_SLOT", { client: "Claude Code", cwd: dirB }), true);
    assert.equal(await vault.hasTemporaryAccess("MULTI_SLOT", { client: "Devin", cwd: dirA }), false);

    const meta = await vault.getMeta("MULTI_SLOT");
    assert.equal(meta.grants.length, 3);
    const codexGrant = meta.grants.find((g) => g.client === "Codex");
    assert.equal(meta.allowedUntil, codexGrant.until, "allowedUntil should reflect the latest active grant");

    // AAD v3 binds exact canonical allows order and values: reordering, forging, or editing fails GCM auth.
    const validDisk = readFileSync(path, "utf8");

    const reordered = JSON.parse(validDisk);
    reordered.entries.MULTI_SLOT.allows.reverse();
    writeFileSync(path, JSON.stringify(reordered));
    await assert.rejects(vault.hasTemporaryAccess("MULTI_SLOT", { client: "Codex", cwd: dirA }));
    await assert.rejects(vault.peekSecret("MULTI_SLOT"));

    const forged = JSON.parse(validDisk);
    forged.entries.MULTI_SLOT.allows.push({ until: new Date(Date.now() + 999_999).toISOString(), client: "Devin", cwd: vault.normalizeScopeCwd(dirA) });
    writeFileSync(path, JSON.stringify(forged));
    await assert.rejects(vault.hasTemporaryAccess("MULTI_SLOT", { client: "Devin", cwd: dirA }));

    const mixed = JSON.parse(validDisk);
    mixed.entries.MULTI_SLOT.allow = mixed.entries.MULTI_SLOT.allows[0];
    writeFileSync(path, JSON.stringify(mixed));
    await assert.rejects(vault.hasTemporaryAccess("MULTI_SLOT", { client: "Codex", cwd: dirA }), /Malformed grant/);

    writeFileSync(path, validDisk);

    // Targeted revoke removes only the matching grant and re-seals cleanly.
    assert.equal(await vault.revokeTemporaryAccess("MULTI_SLOT", { client: "Codex", cwd: dirA }), true);
    assert.equal(await vault.revokeTemporaryAccess("MULTI_SLOT", { client: "Codex", cwd: dirA }), false);
    assert.equal(await vault.hasTemporaryAccess("MULTI_SLOT", { client: "Codex", cwd: dirA }), false);
    assert.equal(await vault.hasTemporaryAccess("MULTI_SLOT", { client: "Claude Code", cwd: dirA }), true);
    assert.equal(await vault.hasTemporaryAccess("MULTI_SLOT", { client: "Claude Code", cwd: dirB }), true);
    assert.equal((await vault.getMeta("MULTI_SLOT")).grants.length, 2);

    // Wildcard revoke removes all grants on the secret.
    assert.equal(await vault.revokeTemporaryAccess("MULTI_SLOT"), true);
    assert.equal(await vault.revokeTemporaryAccess("MULTI_SLOT"), false);
    const afterClear = await vault.getMeta("MULTI_SLOT");
    assert.equal(afterClear.grants, undefined);
    assert.equal(afterClear.allowedUntil, undefined);
    assert.equal(await vault.peekSecret("MULTI_SLOT"), "multi-slot-secret");

    // Cap at 16 active grants (newest grant is preserved when evicting soonest-expiring old slot).
    for (let i = 0; i < 18; i++) {
      await vault.grantTemporaryAccess(["MULTI_SLOT"], { client: `Client${i}`, cwd: dirA }, (i + 1) * 60_000);
    }
    const cappedMeta = await vault.getMeta("MULTI_SLOT");
    assert.equal(cappedMeta.grants.length, 16);
    assert.equal(await vault.hasTemporaryAccess("MULTI_SLOT", { client: "Client17", cwd: dirA }), true);

    // Backward compatibility: legacy v2 entry with single `allow` reads cleanly and migrates on write.
    const keyB64 = new Entry("hushkey", `vault-master-key:${process.env.HUSHKEY_HOME}`).getPassword();
    const key = Buffer.from(keyB64, "base64");
    const salt = randomBytes(32);
    const saltB64 = salt.toString("base64");
    const iv = randomBytes(12);
    const subkey = Buffer.from(hkdfSync("sha512", key, salt, Buffer.from("hushkey-entry-v2:LEGACY_ALLOW"), 32));
    const legacyGrant = { until: new Date(Date.now() + 30 * 60_000).toISOString(), client: "antigravity-client", cwd: vault.normalizeScopeCwd(dirA) };
    const cipher = createCipheriv("aes-256-gcm", subkey, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(JSON.stringify([3, "LEGACY_ALLOW", true, null, [legacyGrant.until, legacyGrant.client, legacyGrant.cwd], saltB64])));
    const data = Buffer.concat([cipher.update("legacy-allow-secret", "utf8"), cipher.final()]);

    const disk = JSON.parse(readFileSync(path, "utf8"));
    disk.entries.LEGACY_ALLOW = {
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expiresAt: null,
      confirm: true,
      client: "antigravity-client",
      allow: legacyGrant,
      aad: 3,
      salt: saltB64,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
    writeFileSync(path, JSON.stringify(disk, null, 2));

    assert.equal(await vault.peekSecret("LEGACY_ALLOW"), "legacy-allow-secret");
    assert.equal(await vault.hasTemporaryAccess("LEGACY_ALLOW", { client: "Antigravity", cwd: dirA }), true);
    const legacyMeta = await vault.getMeta("LEGACY_ALLOW");
    assert.equal(legacyMeta.client, "Antigravity");
    assert.equal(legacyMeta.grants.length, 1);
    assert.equal(legacyMeta.grants[0].client, "Antigravity");

    // Writing a second grant transparently migrates `allow` -> `allows` without losing the legacy grant.
    await vault.grantTemporaryAccess(["LEGACY_ALLOW"], { client: "Codex", cwd: dirA }, 15 * 60_000);
    const migratedDisk = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(migratedDisk.entries.LEGACY_ALLOW.allow, undefined);
    assert.equal(migratedDisk.entries.LEGACY_ALLOW.allows.length, 2);
    assert.equal(await vault.hasTemporaryAccess("LEGACY_ALLOW", { client: "Antigravity", cwd: dirA }), true);
    assert.equal(await vault.hasTemporaryAccess("LEGACY_ALLOW", { client: "Codex", cwd: dirA }), true);
  } finally {
    await vault.deleteSecret("MULTI_SLOT");
    await vault.deleteSecret("LEGACY_ALLOW");
  }
});

test("multi-secret approve() renews all confirmable secrets shown on 15m/1h approval", async () => {
  const { mkdirSync } = await import("node:fs");
  const dir = join(process.env.HUSHKEY_HOME, "multi-renew");
  mkdirSync(dir, { recursive: true });
  await vault.setSecret("RENEW_A", "val-a-12345", { expiresAt: null, confirm: true });
  await vault.setSecret("RENEW_B", "val-b-12345", { expiresAt: null, confirm: true });
  try {
    // RENEW_A already has a short 10s grant; RENEW_B is ungranted.
    await vault.grantTemporaryAccess(["RENEW_A"], { client: "Claude Code", cwd: dir }, 10_000);
    const beforeUntil = Date.parse((await vault.getMeta("RENEW_A")).allowedUntil);

    const allow1h = async () => ({ status: "approved", always: false, remember: "1h" });
    const res = await runCaptured({
      argv: [process.execPath, "-e", "console.log('ok')"],
      secrets: ["RENEW_A", "RENEW_B"],
      cwd: dir,
      client: "Claude Code",
      ask: allow1h,
    });
    assert.equal(res.exitCode, 0);

    const afterA = Date.parse((await vault.getMeta("RENEW_A")).allowedUntil);
    const afterB = Date.parse((await vault.getMeta("RENEW_B")).allowedUntil);
    assert.ok(afterA > beforeUntil + 30 * 60_000, "already-granted secret should be renewed to 1h");
    assert.ok(afterB > Date.now() + 30 * 60_000, "newly approved secret should have 1h grant");
    assert.equal(readActivity({ name: "RENEW_A", limit: 1 })[0].approval, "1h");
  } finally {
    await vault.deleteSecret("RENEW_A");
    await vault.deleteSecret("RENEW_B");
  }
});

test("runCaptured validates pre-approval, supports argv/stdin/env/dryRun/onPhase/aborted, and PS5.1/using fixes", async () => {
  const { mkdirSync } = await import("node:fs");
  const dir = join(process.env.HUSHKEY_HOME, "runner-v06");
  const notADir = join(process.env.HUSHKEY_HOME, "not-a-dir.txt");
  mkdirSync(dir, { recursive: true });
  writeFileSync(notADir, "file");
  await vault.setSecret("RUN_V06", "v06-secret-999", { expiresAt: null, confirm: true });
  try {
    const mustNotAsk = async () => assert.fail("validation/dryRun must not open approval window");

    // Pre-approval validation catches bad cwd, XOR command/argv, and blocked non-secret env keys.
    await assert.rejects(
      runCaptured({ command: "echo hi", secrets: ["RUN_V06"], cwd: join(dir, "does-not-exist"), ask: mustNotAsk }),
      /Working directory does not exist/,
    );
    await assert.rejects(
      runCaptured({ command: "echo hi", secrets: ["RUN_V06"], cwd: notADir, ask: mustNotAsk }),
      /not a directory/,
    );
    await assert.rejects(
      runCaptured({ command: "echo hi", argv: [process.execPath, "-v"], secrets: ["RUN_V06"], cwd: dir, ask: mustNotAsk }),
      /not both/,
    );
    await assert.rejects(
      runCaptured({ secrets: ["RUN_V06"], cwd: dir, ask: mustNotAsk }),
      /Provide either command or argv/,
    );
    await assert.rejects(
      runCaptured({ argv: [process.execPath, "-v"], env: { NODE_OPTIONS: "--evil" }, secrets: ["RUN_V06"], cwd: dir, ask: mustNotAsk }),
      /Refusing to inject/,
    );

    // dryRun reports readiness and guardedSecrets without prompting or spawning.
    const dry = await runCaptured({
      argv: [process.execPath, "-e", "process.exit(99)"],
      secrets: ["RUN_V06"],
      cwd: dir,
      client: "Claude Code",
      dryRun: true,
      ask: mustNotAsk,
    });
    assert.deepEqual(dry, {
      dryRun: true,
      ready: true,
      needsApproval: true,
      guardedSecrets: ["RUN_V06"],
      shell: "direct",
      cwd: dir,
    });

    // argv + stdin + env + onPhase work cleanly with zero shell escaping and redaction.
    const phases = [];
    let askedReq;
    const res = await runCaptured({
      argv: [process.execPath, "-"],
      stdin: "console.log(process.env.NON_SECRET + ':' + process.env.MY_TOK);",
      env: { NON_SECRET: "plain-cfg" },
      secrets: ["MY_TOK=RUN_V06"],
      cwd: dir,
      client: "Claude Code",
      onPhase: (p) => phases.push(p),
      ask: async (req) => {
        askedReq = req;
        return { status: "approved", always: false };
      },
    });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.aborted, false);
    assert.equal(res.stdout.trim(), "plain-cfg:[hushkey:RUN_V06]");
    assert.deepEqual(phases, ["approval", "running"]);
    assert.deepEqual(askedReq.argv, [process.execPath, "-"]);
    assert.deepEqual(askedReq.env, { NON_SECRET: "plain-cfg" });

    // Aborted execution tracks aborted: true in both RunResult and Activity.
    await vault.updateSecret("RUN_V06", { confirm: false });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const abortedRes = await runCaptured({
      argv: [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
      secrets: ["RUN_V06"],
      cwd: dir,
      signal: ac.signal,
    });
    assert.equal(abortedRes.aborted, true);
    assert.equal(abortedRes.timedOut, false);
    assert.equal(readActivity({ name: "RUN_V06", limit: 1 })[0].aborted, true);

    if (process.platform === "win32") {
      // PowerShell `using namespace` must not break on UTF-8 preamble.
      const usingRes = await runCaptured({
        command: "using namespace System.Collections.Generic; $l = [List[string]]::new(); $l.Add($env:RUN_V06); Write-Output $l[0]",
        secrets: ["RUN_V06"],
        shell: "pwsh",
        cwd: dir,
      });
      assert.equal(usingRes.exitCode, 0, usingRes.stderr);
      assert.equal(usingRes.stdout.trim(), "[hushkey:RUN_V06]");

      // PowerShell 5.1 non-zero exit with && returns concise AX hint.
      const ps51 = await runCaptured({
        command: "Write-Output a && Write-Output b",
        secrets: ["RUN_V06"],
        shell: "powershell",
        cwd: dir,
      });
      assert.notEqual(ps51.exitCode, 0);
      assert.match(ps51.hint ?? "", /PowerShell 5\.1/);
      assert.match(ps51.hint ?? "", /pwsh/);
    }
  } finally {
    await vault.deleteSecret("RUN_V06");
  }
});

test("createBoundedOutput preserves 20KB head + 80KB tail with byte marker and scrubs across split", () => {
  const out = createBoundedOutput(new Map([["MID", "middle-secret-token-777"]]));
  const headText = "HEAD_STACK_TRACE:" + "a".repeat(25_000);
  const middleText = "middle-secret-token-777" + "m".repeat(25_000);
  const tailText = "z".repeat(85_000) + ":TAIL_SUMMARY";
  out.push(Buffer.from(headText));
  out.push(Buffer.from(middleText));
  out.push(Buffer.from(tailText));
  const result = out.finish();
  assert.ok(result.startsWith("HEAD_STACK_TRACE:"), "head must be preserved");
  assert.ok(result.endsWith(":TAIL_SUMMARY"), "tail must be preserved");
  assert.match(result, /\[\.\.\. truncated \d+ bytes \.\.\.\]/);
  assert.ok(!result.includes("middle-secret-token-777"), "secret must never survive");
});

test("scrubs lowercase percent-encoding, + form-encoding, trimmed encodings, and ignores JSON/env boilerplate", () => {
  const scrub = createScrubber(new Map([["SPACED", "  my secret/val+1  "]]));
  assert.equal(scrub("q=my%20secret%2fval%2b1"), "q=[hushkey:SPACED]");
  assert.equal(scrub("q=my+secret%2Fval%2B1"), "q=[hushkey:SPACED]");
  assert.equal(scrub("q=my+secret%2fval%2b1"), "q=[hushkey:SPACED]");
  assert.equal(scrub(`b64=${Buffer.from("my secret/val+1").toString("base64")}`), "b64=[hushkey:SPACED]");

  const gcpJson = [
    "{",
    '  "type": "service_account",',
    '  "project_id": "demo-proj",',
    '  "private_key_id": "deadbeef1234567890",',
    '  "private_key": "-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBK\\n-----END PRIVATE KEY-----\\n",',
    '  "token_uri": "https://oauth2.googleapis.com/token",',
    '  "universe_domain": "googleapis.com"',
    "}",
  ].join("\n");
  const envBlob = "PORT=3000\nNODE_ENV=production\nDEBUG=true\nAPI_KEY=sk-live-real-secret-8899\n";
  const multiScrub = createScrubber(new Map([["GCP", gcpJson], ["ENV", envBlob]]));

  // Boilerplate lines stay intact (no false positives).
  assert.equal(multiScrub('"type": "service_account", PORT=3000 NODE_ENV=production'), '"type": "service_account", PORT=3000 NODE_ENV=production');
  assert.equal(multiScrub("https://oauth2.googleapis.com/token"), "https://oauth2.googleapis.com/token");
  // Real secret material is scrubbed.
  assert.equal(multiScrub("id=deadbeef1234567890"), "id=[hushkey:GCP]");
  assert.equal(multiScrub("pem=MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBK"), "pem=[hushkey:GCP]");
  assert.equal(multiScrub("key=sk-live-real-secret-8899"), "key=[hushkey:ENV]");
});
