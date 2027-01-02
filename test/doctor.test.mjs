import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HUSHKEY_AUTO_ANSWER ??= "approve";

const ROOT = mkdtempSync(join(tmpdir(), "hushkey-doctor-test-"));
const HOME = join(ROOT, "home");
const BACKUP_DIR = join(ROOT, "backups");
mkdirSync(HOME, { recursive: true });
mkdirSync(BACKUP_DIR, { recursive: true });
process.env.HUSHKEY_HOME = HOME;
process.env.HUSHKEY_BACKUP_DIR = BACKUP_DIR;

const doctor = await import("../dist/src/doctor.js");
const vault = await import("../dist/src/vault.js");
const hello = await import("../dist/src/hello.js");
const manager = await import("../dist/src/manager.js");
const guard = await import("../dist/src/guard.js");
const clipboard = await import("../dist/src/clipboard.js");
const dialog = await import("../dist/src/dialog.js");
const runner = await import("../dist/src/runner.js");

after(async () => {
  clipboard.cancelClipboardTimers();
  hello.setHelloHelper();
  vault.relock();
  try {
    await vault.destroyVault();
  } catch {}
  rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("ACL_WRITE_MASK excludes ReadAndExecute/Synchronize and flags write/delete/ACL bits", () => {
  const READ_AND_EXECUTE = 0x0002_00a9;
  const SYNCHRONIZE = 0x0010_0000;
  const READ_ONLY = 0x0002_0089;
  const WRITE_DATA = 0x0000_0002;
  const APPEND_DATA = 0x0000_0004;
  const WRITE_EA = 0x0000_0010;
  const DELETE_CHILD = 0x0000_0040;
  const WRITE_ATTR = 0x0000_0100;
  const DELETE = 0x0001_0000;
  const CHANGE_PERMS = 0x0004_0000;
  const TAKE_OWNERSHIP = 0x0008_0000;
  const MODIFY = 0x0003_01bf;
  const FULL_CONTROL = 0x001f_01ff;

  assert.equal(doctor.ACL_WRITE_MASK, 0x000d_0156);
  assert.equal(doctor.isWritableAclRights(READ_AND_EXECUTE), false);
  assert.equal(doctor.isWritableAclRights(SYNCHRONIZE), false);
  assert.equal(doctor.isWritableAclRights(READ_AND_EXECUTE | SYNCHRONIZE), false);
  assert.equal(doctor.isWritableAclRights(READ_ONLY | SYNCHRONIZE), false);

  for (const bit of [
    WRITE_DATA,
    APPEND_DATA,
    WRITE_EA,
    DELETE_CHILD,
    WRITE_ATTR,
    DELETE,
    CHANGE_PERMS,
    TAKE_OWNERSHIP,
    MODIFY,
    FULL_CONTROL,
    READ_AND_EXECUTE | SYNCHRONIZE | WRITE_DATA,
  ]) {
    assert.equal(doctor.isWritableAclRights(bit), true, `expected 0x${bit.toString(16)} to be writable`);
  }
});

test("looseInstallAcl does not flag BUILTIN\\Users:(OI)(CI)(RX) but flags WriteData, Modify, and FullControl", { skip: process.platform !== "win32" }, () => {
  const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

  const makeAclDir = (label, rightsExpr) => {
    const dir = join(ROOT, `acl-${label}`);
    mkdirSync(dir, { recursive: true });
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$p = $env:HUSHKEY_TEST_DIR",
      "$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
      "$users = New-Object System.Security.Principal.SecurityIdentifier([System.Security.Principal.WellKnownSidType]::BuiltinUsersSid, $null)",
      "$inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit",
      "$prop = [System.Security.AccessControl.PropagationFlags]::None",
      "$allow = [System.Security.AccessControl.AccessControlType]::Allow",
      "$acl = New-Object System.Security.AccessControl.DirectorySecurity",
      "$acl.SetAccessRuleProtection($true, $false)",
      "$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($me, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $prop, $allow)))",
      `$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($users, (${rightsExpr}), $inherit, $prop, $allow)))`,
      "[System.IO.Directory]::SetAccessControl($p, $acl)",
    ].join("; ");
    execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, HUSHKEY_TEST_DIR: dir },
      windowsHide: true,
      stdio: "ignore",
    });
    return dir;
  };

  const rxDir = makeAclDir("rx", "[System.Security.AccessControl.FileSystemRights]::ReadAndExecute");
  const wdDir = makeAclDir("wd", "[System.Security.AccessControl.FileSystemRights]::ReadAndExecute -bor [System.Security.AccessControl.FileSystemRights]::WriteData");
  const modDir = makeAclDir("mod", "[System.Security.AccessControl.FileSystemRights]::Modify");
  const fullDir = makeAclDir("full", "[System.Security.AccessControl.FileSystemRights]::FullControl");

  assert.deepEqual(doctor.looseInstallAcl(rxDir), [], "BUILTIN\\Users:(OI)(CI)(RX) must NOT be flagged as writable");
  assert.ok(doctor.looseInstallAcl(wdDir).includes("BUILTIN\\Users"), "WriteData must be flagged");
  assert.ok(doctor.looseInstallAcl(modDir).includes("BUILTIN\\Users"), "Modify must be flagged");
  assert.ok(doctor.looseInstallAcl(fullDir).includes("BUILTIN\\Users"), "FullControl must be flagged");
});

test("manager status() is lightweight and reports backup/stale state without calling collectDoctorReport", async () => {
  await vault.setSecret("STATUS_A", "val-status-a", { expiresAt: null, confirm: true });
  await vault.setSecret("STATUS_B", "val-status-b", { expiresAt: null, confirm: false });
  const stalePath = join(HOME, "vault.json.damaged-1700000000001");
  writeFileSync(stalePath, "{broken", "utf8");

  try {
    const handlers = manager.createManagerHandlers(join(ROOT, "cli.js"));
    const started = performance.now();
    const st = await handlers.status();
    const elapsedMs = performance.now() - started;

    assert.equal(st.secretCount, 2);
    assert.equal(st.unguardedCount, 1);
    assert.equal(st.latestBackupAt, null);
    assert.equal(st.changedSinceBackup, 2);
    assert.ok(st.staleCopies.includes("vault.json.damaged-1700000000001"));
    assert.equal(st.dataDir, HOME);
    assert.ok(elapsedMs < 300, `lightweight status() should finish without spawning powershell (took ${Math.round(elapsedMs)}ms)`);
  } finally {
    rmSync(stalePath, { force: true });
    await vault.deleteSecrets(["STATUS_A", "STATUS_B"]);
  }
});

test("updateMany is atomic with metadata fast-path, dryRun preview skips Hello when locked, and Hello reasons are forwarded", async () => {
  const seenReasons = [];
  let signCalls = 0;

  hello.setHelloHelper(async (action, name, challenge, _signal, reason) => {
    if (action === "status" || action === "delete") return { status: "ok" };
    if (action === "sign") {
      signCalls++;
      seenReasons.push(reason ?? "");
    }
    return {
      status: "ok",
      signature: createHmac("sha256", "doctor-test-hello-key").update(name).update(challenge).digest("hex"),
    };
  });

  try {
    await vault.setSecrets([
      { name: "BATCH_A", value: "same-secret-value-123", expiresAt: null, confirm: true, group: "old" },
      { name: "BATCH_B", value: "unique-secret-value-456", expiresAt: null, confirm: true, group: "old" },
    ]);
    await vault.enableHelloLock();

    const handlers = manager.createManagerHandlers(join(ROOT, "cli.js"));

    // 1. Metadata-only batch group update skips Windows Hello completely.
    vault.relock();
    signCalls = 0;
    seenReasons.length = 0;
    const grpRes = await handlers.updateMany(["BATCH_A", "BATCH_B", "NO_SUCH_KEY"], { group: "prod" });
    assert.deepEqual(grpRes.updated, ["BATCH_A", "BATCH_B"]);
    assert.equal(signCalls, 0, "group-only batch update must skip Windows Hello");
    assert.equal((await vault.getMeta("BATCH_A")).group, "prod");
    assert.equal((await vault.getMeta("BATCH_B")).group, "prod");

    // 2. Locked .env dryRun preview must NOT trigger Windows Hello (skips duplicate fingerprinting while locked).
    vault.relock();
    signCalls = 0;
    seenReasons.length = 0;
    const lockedPreview = await handlers.importEnvPreview({
      text: "BATCH_A=same-secret-value-123\nNEW_DUP=same-secret-value-123\nNEW_FRESH=brand-new-999\n",
      expires: "never",
      confirm: true,
      overwrite: false,
    });
    assert.equal(signCalls, 0, "locked dryRun preview must not prompt Windows Hello");
    assert.deepEqual(lockedPreview.added, ["NEW_DUP", "NEW_FRESH"]);
    assert.deepEqual(lockedPreview.skipped, ["BATCH_A"]);
    assert.deepEqual(lockedPreview.duplicates, {});

    // 3. Batch confirm toggle triggers exactly ONE Windows Hello sign with a clear reason and keeps AAD valid.
    vault.relock();
    signCalls = 0;
    seenReasons.length = 0;
    const confirmRes = await handlers.updateMany(["BATCH_A", "BATCH_B"], { confirm: false });
    assert.deepEqual(confirmRes.updated, ["BATCH_A", "BATCH_B"]);
    assert.equal(signCalls, 1, "atomic updateMany must require only one Hello unlock");
    assert.match(seenReasons[0], /批量更新/);
    assert.equal(await vault.peekSecret("BATCH_A"), "same-secret-value-123");
    assert.equal(await vault.peekSecret("BATCH_B"), "unique-secret-value-456");

    // 4. Cached unlock allows dryRun preview to compute duplicate fingerprints without another Hello prompt.
    signCalls = 0;
    const cachedPreview = await handlers.importEnvPreview({
      text: "NEW_DUP=same-secret-value-123\nNEW_FRESH=brand-new-999\n",
      expires: "never",
      confirm: true,
      overwrite: false,
    });
    assert.equal(signCalls, 0, "cached key dryRun preview must not trigger another Hello prompt");
    assert.deepEqual(cachedPreview.duplicates, { NEW_DUP: ["BATCH_A"] });

    // 5. Real importEnvApply, backup, importBackup, guard rename/details, and unlock forward clear reasons.
    vault.relock();
    signCalls = 0;
    seenReasons.length = 0;
    await handlers.importEnvApply({
      text: "IMPORTED_ONE=val-imported-1\n",
      expires: "never",
      confirm: true,
      overwrite: false,
    });
    assert.equal(signCalls, 1);
    assert.match(seenReasons[0], /批量导入/);

    vault.relock();
    signCalls = 0;
    seenReasons.length = 0;
    let createdBackupFile;
    try {
      const bk = await handlers.backup({ mode: "passphrase", passphrase: "test-backup-passphrase" });
      assert.equal(signCalls, 1);
      assert.match(seenReasons[0], /导出/);
      assert.ok(bk.file);
      createdBackupFile = bk.file;
    } finally {
      if (createdBackupFile) rmSync(createdBackupFile, { force: true });
    }

    vault.relock();
    signCalls = 0;
    seenReasons.length = 0;
    await guard.renameWithConsent("IMPORTED_ONE", "IMPORTED_RENAMED", { client: "Codex" });
    assert.equal(signCalls, 1);
    assert.match(seenReasons[0], /密钥改名/);

    vault.relock();
    signCalls = 0;
    seenReasons.length = 0;
    await guard.changeDetails("BATCH_A", { confirm: true }, { client: "Codex" });
    assert.equal(signCalls, 1);
    assert.match(seenReasons[0], /修改密钥/);

    vault.relock();
    signCalls = 0;
    seenReasons.length = 0;
    await handlers.unlock({});
    assert.equal(signCalls, 1);
    assert.match(seenReasons[0], /锁定/);
  } finally {
    hello.setHelloHelper();
    vault.relock();
    if (vault.vaultLocked()) {
      await vault.disableLock().catch(() => {});
    }
    await vault.deleteSecrets(["BATCH_A", "BATCH_B", "IMPORTED_ONE", "IMPORTED_RENAMED"]);
  }
});

test("buildNativeClipboardArgs builds sensitive/plain and clear-ms flags cleanly", () => {
  assert.deepEqual(clipboard.buildNativeClipboardArgs(), ["clipboard-write"]);
  assert.deepEqual(clipboard.buildNativeClipboardArgs({ sensitive: true, clearAfterMs: 30_000 }), [
    "clipboard-write",
    "--clear-ms",
    "30000",
  ]);
  assert.deepEqual(clipboard.buildNativeClipboardArgs({ sensitive: false, clearAfterMs: 0 }), [
    "clipboard-write",
    "--plain",
  ]);
  assert.deepEqual(clipboard.buildNativeClipboardArgs({ sensitive: false, clearAfterMs: 1234.9 }), [
    "clipboard-write",
    "--plain",
    "--clear-ms",
    "1234",
  ]);
});

function extractInjectedReq(html) {
  const match = /^const req = (\{.*\});$/m.exec(html);
  assert.ok(match, "rendered prompt HTML must contain injected req JSON");
  return JSON.parse(match[1]);
}

async function fetchPromptReqAndClose(startPrompt) {
  let capturedReq;
  const result = await startPrompt((url) => {
    void (async () => {
      const htmlRes = await fetch(url);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(!html.includes("/*__HUSHKEY_ICON__*/"), "icon placeholder must be replaced");
      capturedReq = extractInjectedReq(html);
      const origin = new URL(url).origin;
      await fetch(`${url}/decline`, {
        method: "POST",
        headers: { Origin: origin, "X-Hushkey-Session": capturedReq.session, "Content-Type": "application/json" },
        body: "{}",
      });
    })();
  });
  return { req: capturedReq, result };
}

test("run_with_secrets({ dryRun: true }) with an unexpired grant on a locked vault NEVER calls Hello / unlocks", async () => {
  const workDir = join(ROOT, "dryrun-locked-cwd");
  const otherDir = join(ROOT, "dryrun-other-cwd");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });

  let signCalls = 0;
  const seenReasons = [];
  hello.setHelloHelper(async (action, name, challenge, _signal, reason) => {
    if (action === "status" || action === "delete") return { status: "ok" };
    if (action === "sign") {
      signCalls++;
      seenReasons.push(reason ?? "");
    }
    return {
      status: "ok",
      signature: createHmac("sha256", "dryrun-hello-key").update(name).update(challenge).digest("hex"),
    };
  });

  try {
    await vault.setSecret("DRY_LOCKED", "dry-locked-secret-value", { expiresAt: null, confirm: true });
    await vault.grantTemporaryAccess(["DRY_LOCKED"], { client: "Claude Code", cwd: workDir }, 15 * 60_000);
    await vault.enableHelloLock();

    // Cold cache: dryRun must inspect metadata grants directly without calling Windows Hello.
    vault.relock();
    signCalls = 0;
    seenReasons.length = 0;
    assert.equal(vault.needsInteractiveUnlock(), true);

    const dryGranted = await runner.runCaptured({
      argv: [process.execPath, "-e", "console.log('should-not-run')"],
      secrets: ["DRY_LOCKED"],
      client: "Claude Code",
      cwd: workDir,
      dryRun: true,
    });
    assert.equal(signCalls, 0, "dryRun with an unexpired grant must NEVER trigger Windows Hello");
    assert.equal(vault.isUnlockedCached(), false, "dryRun must leave the vault locked");
    assert.deepEqual(dryGranted, {
      dryRun: true,
      ready: true,
      needsApproval: false,
      guardedSecrets: [],
      shell: "direct",
      cwd: workDir,
    });

    // Different client or different cwd still reports needsApproval: true without touching Hello.
    const dryOtherClient = await runner.runCaptured({
      argv: [process.execPath, "-e", "console.log('no')"],
      secrets: ["DRY_LOCKED"],
      client: "Codex",
      cwd: workDir,
      dryRun: true,
    });
    assert.equal(signCalls, 0);
    assert.equal(dryOtherClient.needsApproval, true);
    assert.deepEqual(dryOtherClient.guardedSecrets, ["DRY_LOCKED"]);

    const dryOtherDir = await runner.runCaptured({
      argv: [process.execPath, "-e", "console.log('no')"],
      secrets: ["DRY_LOCKED"],
      client: "Claude Code",
      cwd: otherDir,
      dryRun: true,
    });
    assert.equal(signCalls, 0);
    assert.equal(dryOtherDir.needsApproval, true);

    // Real execution (dryRun: false) STILL verifies AAD via Windows Hello on a cold cache.
    const real = await runner.runCaptured({
      argv: [process.execPath, "-e", "console.log('len=' + process.env.DRY_LOCKED.length)"],
      secrets: ["DRY_LOCKED"],
      client: "Claude Code",
      cwd: workDir,
      ask: async () => assert.fail("granted real execution must not open approval window"),
    });
    assert.equal(real.exitCode, 0, real.stderr);
    assert.equal(real.stdout.trim(), "len=23");
    assert.equal(signCalls, 1, "real execution must unlock once to verify AAD and decrypt");
    assert.match(seenReasons[0], /Claude Code/);
    assert.match(seenReasons[0], /DRY_LOCKED/);
  } finally {
    if (vault.vaultLocked()) {
      await vault.disableLock();
    }
    vault.relock();
    hello.setHelloHelper();
    await vault.deleteSecret("DRY_LOCKED");
  }
});

test("promptForDelete sets needsUnlock: false while promptForApproval and promptForSecret reflect locked state cleanly", async () => {
  hello.setHelloHelper(async (action, name, challenge) => {
    if (action === "status" || action === "delete") return { status: "ok" };
    return {
      status: "ok",
      signature: createHmac("sha256", "lock-payload-hello-key").update(name).update(challenge).digest("hex"),
    };
  });

  try {
    await vault.setSecret("LOCK_UI_KEY", "lock-ui-secret-value", { expiresAt: null, confirm: true });
    await vault.enableHelloLock();

    // 1. Cold locked vault: delete ALWAYS has needsUnlock: false; approval & secret reflect needsUnlock: true.
    vault.relock();
    assert.equal(vault.needsInteractiveUnlock(), true);

    const delCold = await fetchPromptReqAndClose((open) =>
      dialog.promptForDelete({ name: "LOCK_UI_KEY", client: "Claude Code" }, open),
    );
    assert.equal(delCold.req.needsUnlock, false, "promptForDelete must explicitly set needsUnlock: false");
    assert.equal(delCold.req.lockMode, "hello-v2");

    const apprCold = await fetchPromptReqAndClose((open) =>
      dialog.promptForApproval(
        {
          client: "Claude Code",
          command: "echo hi",
          cwd: ROOT,
          shell: "pwsh",
          secrets: [{ name: "LOCK_UI_KEY" }],
        },
        open,
      ),
    );
    assert.equal(apprCold.req.needsUnlock, true, "promptForApproval must report needsUnlock: true when locked & cold");
    assert.equal(apprCold.req.lockMode, "hello-v2");

    const secCold = await fetchPromptReqAndClose((open) =>
      dialog.promptForSecret(
        {
          name: "NEW_LOCK_KEY",
          purpose: "test",
          client: "Claude Code",
          expires: "never",
          replacing: false,
          onSubmit: async () => {},
        },
        open,
      ),
    );
    assert.equal(secCold.req.needsUnlock, true);
    assert.equal(secCold.req.lockMode, "hello-v2");
    assert.equal(secCold.req.hasOnSubmit, true);

    // 2. Warm unlocked cache: promptForApproval reflects needsUnlock: false while keeping lockMode.
    await vault.peekSecret("LOCK_UI_KEY");
    assert.equal(vault.needsInteractiveUnlock(), false);

    const apprWarm = await fetchPromptReqAndClose((open) =>
      dialog.promptForApproval(
        {
          client: "Claude Code",
          command: "echo hi",
          cwd: ROOT,
          shell: "pwsh",
          secrets: [{ name: "LOCK_UI_KEY" }],
        },
        open,
      ),
    );
    assert.equal(apprWarm.req.needsUnlock, false, "promptForApproval must report needsUnlock: false when cache is warm");
    assert.equal(apprWarm.req.lockMode, "hello-v2");
  } finally {
    if (vault.vaultLocked()) {
      await vault.disableLock();
    }
    vault.relock();
    hello.setHelloHelper();
    await vault.deleteSecret("LOCK_UI_KEY");
  }
});

test("promptForSecret and promptForSecrets onSubmit keeps session open on failure and resolves on retry", async () => {
  let attempts = 0;
  let capturedValue = "";
  const singleResult = await dialog.promptForSecret(
    {
      name: "RETRY_KEY",
      purpose: "test retry",
      client: "Claude Code",
      expires: "never",
      replacing: false,
      onSubmit: async ({ value }) => {
        attempts++;
        if (attempts === 1) {
          throw new Error("Windows Hello was cancelled, so the vault stayed locked.");
        }
        capturedValue = value;
      },
    },
    (url) => {
      void (async () => {
        const html = await (await fetch(url)).text();
        const req = extractInjectedReq(html);
        assert.equal(req.hasOnSubmit, true);
        const origin = new URL(url).origin;
        const headers = { Origin: origin, "X-Hushkey-Session": req.session, "Content-Type": "application/json" };

        const first = await fetch(`${url}/submit`, {
          method: "POST",
          headers,
          body: JSON.stringify({ value: "my-typed-secret", expires: "7d", confirm: true }),
        });
        assert.equal(first.status, 400);
        const errJson = await first.json();
        assert.match(errJson.error, /Windows Hello was cancelled/);

        const second = await fetch(`${url}/submit`, {
          method: "POST",
          headers,
          body: JSON.stringify({ value: "my-typed-secret", expires: "7d", confirm: true }),
        });
        assert.equal(second.status, 200);
      })();
    },
  );
  assert.equal(attempts, 2);
  assert.equal(capturedValue, "my-typed-secret");
  assert.deepEqual(singleResult, { status: "submitted", value: "my-typed-secret", expires: "7d", confirm: true });

  let batchAttempts = 0;
  const batchResult = await dialog.promptForSecrets(
    {
      purpose: "pair",
      items: [
        { name: "PAIR_A", replacing: false },
        { name: "PAIR_B", replacing: false },
      ],
      client: "Claude Code",
      expires: "never",
      onSubmit: async () => {
        batchAttempts++;
        if (batchAttempts === 1) throw new Error("Hello cancelled");
      },
    },
    (url) => {
      void (async () => {
        const html = await (await fetch(url)).text();
        const req = extractInjectedReq(html);
        assert.equal(req.hasOnSubmit, true);
        const origin = new URL(url).origin;
        const headers = { Origin: origin, "X-Hushkey-Session": req.session, "Content-Type": "application/json" };

        const first = await fetch(`${url}/submit`, {
          method: "POST",
          headers,
          body: JSON.stringify({ values: { PAIR_A: "val-a", PAIR_B: "val-b" }, expires: "never", confirm: true }),
        });
        assert.equal(first.status, 400);
        assert.equal((await first.json()).error, "Hello cancelled");

        const second = await fetch(`${url}/submit`, {
          method: "POST",
          headers,
          body: JSON.stringify({ values: { PAIR_A: "val-a", PAIR_B: "val-b" }, expires: "never", confirm: true }),
        });
        assert.equal(second.status, 200);
      })();
    },
  );
  assert.equal(batchAttempts, 2);
  assert.deepEqual(batchResult, {
    status: "submitted",
    values: { PAIR_A: "val-a", PAIR_B: "val-b" },
    expires: "never",
    confirm: true,
  });
});

test("openManager aborts its AbortSignal on close while a vault handler is awaiting", async () => {
  let seenSignal;
  let abortedObserved = false;
  let revealStarted;
  const revealReady = new Promise((resolve) => {
    revealStarted = resolve;
  });

  await dialog.openManager(
    {
      list: async () => [],
      reveal: async (_name, signal) => {
        seenSignal = signal;
        revealStarted();
        return await new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              abortedObserved = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
      update: async () => ({}),
      remove: async () => {},
    },
    (url) => {
      let exitCb;
      void (async () => {
        const html = await (await fetch(url)).text();
        const req = extractInjectedReq(html);
        const origin = new URL(url).origin;
        const headers = { Origin: origin, "X-Hushkey-Session": req.session, "Content-Type": "application/json" };
        // Start an in-flight reveal (simulating waiting on Windows Hello), then close Control Center.
        const pendingReveal = fetch(`${url}/reveal`, {
          method: "POST",
          headers,
          body: JSON.stringify({ name: "SOME_KEY" }),
        }).catch(() => {});
        await revealReady;
        assert.equal(seenSignal.aborted, false);
        exitCb?.();
        await pendingReveal;
      })();
      return {
        onExit(cb) {
          exitCb = cb;
        },
      };
    },
  );

  assert.ok(seenSignal, "openManager must forward an AbortSignal to handlers");
  assert.equal(seenSignal.aborted, true, "closing Control Center must abort its signal");
  assert.equal(abortedObserved, true, "in-flight handler must observe abort immediately");
});

test("buildHelloArgs forwards --theme cleanly from explicit options and ui-prefs.json", () => {
  const challenge = Buffer.from("01020304", "hex");

  assert.deepEqual(
    hello.buildHelloArgs("sign", "hushkey-vault", challenge, "Claude Code · 解锁", { parentPid: 4242, theme: "dark" }),
    ["hello", "sign", "hushkey-vault", "01020304", "--parent-pid", "4242", "--reason", "Claude Code · 解锁", "--theme", "dark"],
  );
  assert.deepEqual(
    hello.buildHelloArgs("create", "hushkey-vault", challenge, undefined, { parentPid: 4242, theme: "light" }),
    ["hello", "create", "hushkey-vault", "01020304", "--parent-pid", "4242", "--theme", "light"],
  );
  assert.deepEqual(
    hello.buildHelloArgs("sign", "hushkey-vault", challenge, undefined, { parentPid: 4242, theme: "auto" }),
    ["hello", "sign", "hushkey-vault", "01020304", "--parent-pid", "4242"],
  );
  assert.deepEqual(
    hello.buildHelloArgs("status", "hushkey-vault", undefined, "ignored", { parentPid: 4242, theme: "dark" }),
    ["hello", "status", "hushkey-vault", "--parent-pid", "4242"],
  );

  // Reading ui-prefs.json automatically when theme option is omitted.
  const prefsFile = join(HOME, "ui-prefs.json");
  try {
    writeFileSync(prefsFile, JSON.stringify({ theme: "dark" }), "utf8");
    const fromPrefsDark = hello.buildHelloArgs("sign", "hushkey-vault", challenge, "test", { parentPid: 111 });
    assert.ok(fromPrefsDark.includes("--theme") && fromPrefsDark[fromPrefsDark.indexOf("--theme") + 1] === "dark");

    writeFileSync(prefsFile, JSON.stringify({ theme: "light" }), "utf8");
    const fromPrefsLight = hello.buildHelloArgs("sign", "hushkey-vault", challenge, "test", { parentPid: 111 });
    assert.ok(fromPrefsLight.includes("--theme") && fromPrefsLight[fromPrefsLight.indexOf("--theme") + 1] === "light");

    writeFileSync(prefsFile, JSON.stringify({ theme: "auto" }), "utf8");
    const fromPrefsAuto = hello.buildHelloArgs("sign", "hushkey-vault", challenge, "test", { parentPid: 111 });
    assert.equal(fromPrefsAuto.includes("--theme"), false);
  } finally {
    rmSync(prefsFile, { force: true });
  }
});

test("matchesAutostartValue checks installed exe path and --tray strictly", () => {
  const exe = "C:\\Users\\Alice\\AppData\\Local\\Programs\\Hushkey\\bin\\hushkey-window.exe";
  assert.equal(manager.matchesAutostartValue(`"${exe}" --tray`, exe), true);
  assert.equal(manager.matchesAutostartValue(`  "c:\\users\\alice\\appdata\\local\\programs\\hushkey\\bin\\hushkey-window.exe" --tray\0 `, exe), true);
  assert.equal(manager.matchesAutostartValue(`${exe} --tray`, exe), true);
  assert.equal(manager.matchesAutostartValue(`"${exe}"`, exe), false, "missing --tray must be false");
  assert.equal(manager.matchesAutostartValue(`"${exe}" --tray-other`, exe), false);
  assert.equal(manager.matchesAutostartValue(`"C:\\Other\\hushkey-window.exe" --tray`, exe), false, "different exe path must be false");
  assert.equal(manager.matchesAutostartValue("", exe), false);
});

test("iconDataUri returns a valid inline image data URI", () => {
  const uri = dialog.iconDataUri();
  assert.match(uri, /^data:image\/(?:png;base64,|svg\+xml,)/);
  assert.ok(!uri.includes('"'), "icon data URI must not contain unescaped double quotes");
});

test("v1.2.0: searchSecrets handles underscores, concatenated tokens, and 1-char tokens", () => {
  const list = [
    { name: "CLOUDFLARE_API_TOKEN", purpose: "DNS & R2", group: "cloudflare" },
    { name: "BAIDU_PADDLEOCR_TOKEN", purpose: "OCR pipeline", group: "ai" },
    { name: "X_API_KEY", purpose: "Social API", group: "social" },
    { name: "NEW_API_KEY", purpose: "Gateway token", group: "ai" },
  ];
  assert.equal(vault.searchSecrets(list, "cloudflare_token")[0]?.name, "CLOUDFLARE_API_TOKEN");
  assert.equal(vault.searchSecrets(list, "paddleocr")[0]?.name, "BAIDU_PADDLEOCR_TOKEN");
  assert.equal(vault.searchSecrets(list, "newapi")[0]?.name, "NEW_API_KEY");
  assert.equal(vault.searchSecrets(list, "x api")[0]?.name, "X_API_KEY");
});

test("v1.2.0: cross-process relock.epoch invalidates cached key, latestBackup rejects PQC key bundles, and manager wires list-backups/pinned/activity filters", async () => {
  const auditMod = await import("../dist/src/audit.js");
  await vault.setSecret("V12_KEY", "v12-secret-value-99", { expiresAt: null, confirm: true, group: "AI" });
  await vault.enablePassphraseLock("v12-relock-passphrase");
  vault.setPassphraseProvider(async () => "v12-relock-passphrase");
  try {
    // Unlock in memory, then simulate another process writing a newer relock.epoch
    assert.equal(await vault.peekSecret("V12_KEY"), "v12-secret-value-99");
    assert.equal(vault.isUnlockedCached(), true);
    const epochFile = join(HOME, "relock.epoch");
    writeFileSync(epochFile, `${Date.now() + 5000}\n`, "utf8");
    assert.equal(vault.isUnlockedCached(), false, "newer relock.epoch must immediately invalidate cached master key");

    // Verify PQC .pub.json in backup dir is NOT treated as a vault backup, while real backups are listed
    const fakePub = join(BACKUP_DIR, "not-a-backup.pub.json");
    writeFileSync(fakePub, JSON.stringify({ format: "hushkey-pqc-public", version: 1 }), "utf8");
    assert.equal(doctor.latestBackup(), undefined, ".pub.json must not count as a backup");

    const exported = await vault.exportVault("v12-backup-passphrase");
    const realBk = join(BACKUP_DIR, "hushkey-backup-20270103-000000.json");
    writeFileSync(realBk, exported.file, "utf8");
    assert.equal(doctor.latestBackup()?.file, realBk);
    const listed = doctor.listBackupFiles();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "hushkey-backup-20270103-000000.json");
    assert.equal(listed[0].mode, "passphrase");

    // Verify importVault({ dryRun: true, overwrite: true }) reports replaced without mutating vault
    const preview = await vault.importVault(exported.file, "v12-backup-passphrase", { overwrite: true, dryRun: true });
    assert.deepEqual(preview.replaced, ["V12_KEY"]);

    // Verify full-log readActivity category + badOnly + client + query filters
    auditMod.record({ event: "run", secrets: ["V12_KEY"], client: "Claude Code", command: "echo ok", exitCode: 0 });
    auditMod.record({ event: "denied", secrets: ["V12_KEY"], client: "Codex", command: "curl bad", approval: "declined" });
    const badOnly = auditMod.readActivity({ name: "V12_KEY", badOnly: true, client: "Codex", query: "curl", limit: 10 });
    assert.equal(badOnly.length, 1);
    assert.equal(badOnly[0].event, "denied");

    // Verify ui-prefs pinned persistence round-trip
    dialog.writeUiPrefs({ pinned: ["V12_KEY", "V12_KEY", "OTHER_KEY"] });
    assert.deepEqual(dialog.readUiPrefs().pinned, ["V12_KEY", "OTHER_KEY"]);

    // Verify manager listBackups & status defaultBackupPubKey
    const handlers = manager.createManagerHandlers(join(ROOT, "cli.js"));
    const bkList = await handlers.listBackups();
    assert.equal(bkList.backups.length, 1);
    const st = await handlers.status();
    assert.equal(st.defaultBackupPubKey, null);
  } finally {
    vault.setPassphraseProvider();
    rmSync(join(BACKUP_DIR, "not-a-backup.pub.json"), { force: true });
    rmSync(join(BACKUP_DIR, "hushkey-backup-20270103-000000.json"), { force: true });
    rmSync(join(HOME, "ui-prefs.json"), { force: true });
    if (vault.vaultLocked()) {
      await vault.disableLock("v12-relock-passphrase");
    }
    await vault.deleteSecret("V12_KEY");
  }
});
