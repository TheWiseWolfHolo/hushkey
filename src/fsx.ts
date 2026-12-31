import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

// Windows refuses open, rename and unlink for a moment while another process is deleting, scanning or
// still holding the same file, and reports it as EPERM, EBUSY or EACCES. Every call that changes a
// file hushkey shares between processes goes through here so the retry is not re-invented per call site.
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);

export function isTransientFsError(error: unknown): boolean {
  return TRANSIENT.has((error as NodeJS.ErrnoException | undefined)?.code ?? "");
}

/** Blocks this thread without spinning. */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs `fn`, retrying while it fails with a transient Windows sharing error. */
export function retryTransient<T>(fn: () => T, attempts = 20, delayMs = 50): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (error) {
      if (attempt >= attempts || !isTransientFsError(error)) throw error;
      sleepSync(delayMs);
    }
  }
}

function assertNotSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new Error(`Refusing to operate on symbolic link: ${path}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
  }
}

/** Writes `content` to `path` through a temporary file that is flushed to disk before it replaces the target. */
export function writeFileDurable(path: string, content: string, tmp: string): void {
  assertNotSymlink(path);
  const fd = openSync(tmp, "wx", 0o600);
  let closed = false;
  try {
    writeSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    closed = true;
    assertNotSymlink(path);
    retryTransient(() => renameSync(tmp, path));
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors while unwinding.
      }
    }
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * Writes sensitive `content` to `path` so no secret bytes hit disk before the file is restricted
 * to the current user (even when the parent directory has a wide ACL).
 */
export function writeFilePrivate(path: string, content: string): void {
  assertNotSymlink(path);
  const tmp = join(dirname(path), `.hushkey-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  let closed = false;
  try {
    restrictToCurrentUser(tmp);
    writeSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    closed = true;
    assertNotSymlink(path);
    retryTransient(() => renameSync(tmp, path));
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors while unwinding.
      }
    }
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Removes a file, waiting out transient sharing errors; a file that is already gone counts as removed. */
export function removeFile(path: string): void {
  rmSync(path, { force: true, maxRetries: 10, retryDelay: 20 });
}

/** Ensures a directory exists with private permissions (0o700 on POSIX, current-user-only ACL on Windows). */
export function ensurePrivateDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform === "win32") {
      restrictToCurrentUser(dir);
    }
  }
}

let cachedSid: string | undefined;

function system32(exe: string): string {
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", exe);
}

/** The SID of the account this process runs as. */
function currentUserSid(): string {
  if (cachedSid) return cachedSid;
  // Full path on purpose: under Git Bash a different `whoami` comes first on PATH.
  const out = execFileSync(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  const sid = /"(S-1-[0-9-]+)"/.exec(out)?.[1];
  if (!sid) throw new Error("Could not determine the current user's SID.");
  cachedSid = sid;
  return sid;
}

/** Sets an owner-only NTFS DACL via .NET FileSecurity/DirectorySecurity when legacy icacls.exe fails (e.g. headless ConPTY exit -1). */
function restrictViaDotNetAcl(path: string, isDirectory: boolean, sid: string): void {
  const psExe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = isDirectory
    ? [
        "$ErrorActionPreference = 'Stop'",
        "$p = $env:HUSHKEY_ACL_TARGET",
        "$sid = New-Object System.Security.Principal.SecurityIdentifier($env:HUSHKEY_ACL_SID)",
        "$acl = New-Object System.Security.AccessControl.DirectorySecurity",
        "$acl.SetAccessRuleProtection($true, $false)",
        "$inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit",
        "$prop = [System.Security.AccessControl.PropagationFlags]::None",
        "$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $prop, [System.Security.AccessControl.AccessControlType]::Allow)",
        "$acl.SetAccessRule($rule)",
        "[System.IO.Directory]::SetAccessControl($p, $acl)",
      ].join("; ")
    : [
        "$ErrorActionPreference = 'Stop'",
        "$p = $env:HUSHKEY_ACL_TARGET",
        "$sid = New-Object System.Security.Principal.SecurityIdentifier($env:HUSHKEY_ACL_SID)",
        "$acl = New-Object System.Security.AccessControl.FileSecurity",
        "$acl.SetAccessRuleProtection($true, $false)",
        "$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)",
        "$acl.SetAccessRule($rule)",
        "[System.IO.File]::SetAccessControl($p, $acl)",
      ].join("; ");
  // Strip PowerShell 7's PSModulePath when spawning Windows PowerShell 5.1 to prevent module load collisions.
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase() !== "PSMODULEPATH") childEnv[k] = v;
  }
  childEnv.HUSHKEY_ACL_TARGET = path;
  childEnv.HUSHKEY_ACL_SID = sid;
  execFileSync(existsSync(psExe) ? psExe : "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: childEnv,
    stdio: "ignore",
    windowsHide: true,
    timeout: 10_000,
  });
}

/**
 * Makes a file or directory readable by the current user only. POSIX mode bits do nothing on NTFS,
 * where a new file inherits whatever its parent grants, so the inherited entries are dropped and
 * replaced with a single grant. No-op outside Windows, where the caller's 0o600 / 0o700 mode applies.
 */
export function restrictToCurrentUser(path: string): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to restrict symbolic link: ${path}`);
  }
  if (process.platform !== "win32") return;
  const sid = currentUserSid();
  const grant = st.isDirectory() ? "(OI)(CI)F" : "F";
  try {
    // First /reset drops any explicit ACEs stamped by a parent token's default DACL (e.g. sandbox
    // group read entries), turning the DACL into inherited entries only; then /inheritance:r +
    // /grant:r removes all inherited entries and leaves the current user as the sole grant.
    execFileSync(system32("icacls.exe"), [path, "/reset", "/L", "/Q"], {
      stdio: "ignore",
      windowsHide: true,
    });
    execFileSync(system32("icacls.exe"), [path, "/inheritance:r", "/grant:r", `*${sid}:${grant}`, "/L", "/Q"], {
      stdio: "ignore",
      windowsHide: true,
    });
  } catch (icaclsError) {
    try {
      restrictViaDotNetAcl(path, st.isDirectory(), sid);
    } catch (fallbackError) {
      const msg = icaclsError instanceof Error ? icaclsError.message : String(icaclsError);
      const fbMsg = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      throw new Error(`Could not restrict ${path} to the current user: ${msg} (fallback failed: ${fbMsg})`);
    }
  }
}
