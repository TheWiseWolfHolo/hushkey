import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { record, type Approval } from "./audit.js";
import { formatClientName } from "./clients.js";
import { preferEnglishUi, promptForApproval } from "./dialog.js";
import { restrictToCurrentUser } from "./fsx.js";
import { grantTemporaryAccess, hasTemporaryAccess, listSecrets, normalizeName, normalizeScopeCwd, pidAlive, revealSecrets, updateSecret } from "./vault.js";
import { createScrubber, createStreamScrubber } from "./scrub.js";

export const SHELLS = ["pwsh", "powershell", "bash", "cmd", "sh"] as const;
export type Shell = (typeof SHELLS)[number];

const OUTPUT_LIMIT = 100_000;

/** Runtime loader / startup variables that alter code execution rather than carrying credentials. */
const BLOCKED_ENV_VARS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "NODE_OPTIONS",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "RUBYOPT",
  "PERL5OPT",
  "BASH_ENV",
  "ENV",
  "JAVA_TOOL_OPTIONS",
  "JDK_JAVA_OPTIONS",
  "DOTNET_STARTUP_HOOKS",
  "PSMODULEPATH",
  "PROMPT_COMMAND",
  // Which program a bare name resolves to.
  "PATH",
  "PATHEXT",
  "COMSPEC",
  // Where interpreters look for code to load.
  "NODE_PATH",
  "PYTHONHOME",
  "PYTHONINSPECT",
  "PYTHONUSERBASE",
  "PERL5LIB",
  "PERLLIB",
  "RUBYLIB",
  // Programs git and ssh run on the command's behalf.
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "NPM_CONFIG_SCRIPT_SHELL",
  "NPM_CONFIG_NODE_OPTIONS",
  "NPM_CONFIG_USERCONFIG",
  "NPM_CONFIG_GLOBALCONFIG",
  // Turns off the check that the secret is being sent to the real server or overrides CA trust.
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SSLKEYLOGFILE",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "AWS_CA_BUNDLE",
  "CARGO_HTTP_CAINFO",
  "DENO_CERT",
  "GIT_SSL_NO_VERIFY",
  "GIT_SSL_CAINFO",
  "PYTHONHTTPSVERIFY",
  // Loader / .NET profiler injection.
  "LD_AUDIT",
  "CORECLR_ENABLE_PROFILING",
  "CORECLR_PROFILER",
  "CORECLR_PROFILER_PATH",
  "COR_ENABLE_PROFILING",
  "COR_PROFILER",
  "COR_PROFILER_PATH",
]);

/** `GIT_CONFIG_*` can set any git option, including the ones that run programs; `HUSHKEY_*` steers hushkey itself. */
const BLOCKED_ENV_PREFIXES = ["GIT_CONFIG_", "HUSHKEY_"];

function isBlockedEnv(name: string): boolean {
  const upper = name.toUpperCase();
  return BLOCKED_ENV_VARS.has(upper) || BLOCKED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

function onPath(exe: string): string | undefined {
  const dirs = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":");
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, exe + ext);
      // lstat, because Store apps like pwsh are app-execution aliases that stat cannot follow.
      try {
        lstatSync(candidate);
        return candidate;
      } catch {
        // Not in this directory.
      }
    }
  }
  return undefined;
}

function gitTool(exe: "bash" | "sh"): string | undefined {
  const roots = [
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs"),
  ];
  for (const root of roots) {
    for (const sub of ["bin", join("usr", "bin")]) {
      const candidate = root && join(root, "Git", sub, `${exe}.exe`);
      if (candidate && existsSync(candidate)) return candidate;
    }
  }
  // System32\bash.exe is WSL, whose environment does not inherit Windows variables.
  const found = onPath(exe);
  return found && !/system32/i.test(found) ? found : undefined;
}

export function defaultShell(): Shell {
  if (process.platform !== "win32") return "sh";
  if (process.env.MSYSTEM) return "bash";
  return onPath("pwsh") ? "pwsh" : "powershell";
}

function resolveShellFile(shell: Shell): string | undefined {
  switch (shell) {
    case "pwsh":
    case "powershell":
      return onPath(shell === "pwsh" ? "pwsh" : "powershell");
    case "bash":
      return process.platform === "win32" ? gitTool("bash") : onPath("bash");
    case "cmd":
      return process.env.ComSpec ?? "cmd.exe";
    case "sh": {
      const file = process.platform === "win32" ? gitTool("sh") : "/bin/sh";
      return file && existsSync(file) ? file : undefined;
    }
  }
}

/** The shells this machine can actually start. */
export function availableShells(): Shell[] {
  return SHELLS.filter((shell) => Boolean(resolveShellFile(shell)));
}

function startsWithPsHeader(command: string): boolean {
  let rest = command;
  while (true) {
    rest = rest.replace(/^[ \t\r\n]+/, "");
    if (/^(?:param\b|#requires\b|using\s+(?:namespace|module|assembly)\b)/i.test(rest)) {
      return true;
    }
    if (rest.startsWith("#")) {
      const nl = rest.indexOf("\n");
      if (nl === -1) return false;
      rest = rest.slice(nl + 1);
      continue;
    }
    return false;
  }
}

function shellInvocation(shell: Shell, command: string, utf8Pipes = false): { file: string; args: string[]; options: SpawnOptions } {
  const file = resolveShellFile(shell);
  if (!file) {
    const avail = availableShells();
    const hint = avail.length > 0 ? ` Available shells: ${avail.join(", ")}.` : "";
    const detail = (shell === "bash" || shell === "sh") && process.platform === "win32"
      ? `${shell} was not found. On Windows, install Git for Windows.`
      : `${shell} was not found on PATH.`;
    throw new Error(`${detail}${hint}`);
  }
  switch (shell) {
    case "pwsh":
    case "powershell": {
      const prefix =
        utf8Pipes && process.platform === "win32" && !startsWithPsHeader(command)
          ? "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
          : "";
      return { file, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${prefix}${command}`], options: {} };
    }
    case "bash":
    case "sh":
      return { file, args: ["-c", command], options: {} };
    case "cmd":
      if (/[\r\n]/.test(command)) {
        throw new Error("cmd shell does not allow newline characters in command; use pwsh, bash, or argv/stdin instead.");
      }
      // Delayed expansion: !NAME! expands after parsing, so a value containing & or | stays data.
      return { file, args: ["/d", "/v:on", "/s", "/c", `"${command}"`], options: { windowsVerbatimArguments: true } };
  }
}

function setEnvEntry(env: NodeJS.ProcessEnv, key: string, value: string): void {
  if (process.platform === "win32") {
    const upper = key.toUpperCase();
    for (const existing of Object.keys(env)) {
      if (existing.toUpperCase() === upper && existing !== key) {
        delete env[existing];
      }
    }
  }
  env[key] = value;
}

export interface Binding {
  envVar: string;
  name: string;
  /** The variable holds the path of a private temporary file with the value, not the value itself. */
  file: boolean;
}

/**
 * Parses bindings: `NAME` sets $NAME, `ENV_VAR=NAME` sets a differently named variable, and
 * `ENV_VAR=@NAME` writes the value to a temporary file and sets the variable to its path.
 */
export function parseBindings(specs: string[]): Binding[] {
  const bindings = new Map<string, Binding>();
  const seenUpper = new Map<string, string>();
  const register = (binding: Binding) => {
    if (process.platform === "win32") {
      const upper = binding.envVar.toUpperCase();
      const prev = seenUpper.get(upper);
      if (prev !== undefined && prev !== binding.envVar) {
        throw new Error(`Conflicting environment variable names "${prev}" and "${binding.envVar}" (Windows environment variables are case-insensitive).`);
      }
      seenUpper.set(upper, binding.envVar);
    }
    bindings.set(binding.envVar, binding);
  };
  for (const spec of specs) {
    const eq = spec.indexOf("=");
    if (eq === -1) {
      const name = normalizeName(spec);
      if (isBlockedEnv(name)) throw new Error(`Refusing to inject runtime loader variable "${name}".`);
      register({ envVar: name, name, file: false });
      continue;
    }
    const envVar = spec.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar)) throw new Error(`Invalid environment variable name "${envVar}".`);
    if (isBlockedEnv(envVar)) throw new Error(`Refusing to inject runtime loader variable "${envVar}".`);
    const target = spec.slice(eq + 1).trim();
    const file = target.startsWith("@");
    register({ envVar, name: normalizeName(file ? target.slice(1) : target), file });
  }
  return [...bindings.values()];
}

/** Removes secret files left behind by a run whose process died before it could clean up. */
function sweepRunDirs(): void {
  let entries: string[];
  try {
    entries = readdirSync(tmpdir());
  } catch {
    return;
  }
  for (const entry of entries) {
    try {
      const pid = Number(/^hushkey-run-(\d+)-/.exec(entry)?.[1]);
      if (!pid || pidAlive(pid)) continue;
      const path = join(tmpdir(), entry);
      const st = lstatSync(path);
      if (!st.isDirectory()) continue;
      if (Date.now() - st.mtimeMs > 60_000) rmSync(path, { recursive: true, force: true });
    } catch {
      // Best effort; another process may have removed or modified it concurrently.
    }
  }
}

/**
 * Writes the file-bound secrets into a directory only this user can read and points their
 * variables at the files. The returned function deletes them again.
 */
function writeSecretFiles(bindings: Binding[], values: Map<string, string>, env: NodeJS.ProcessEnv): () => void {
  const files = bindings.filter((binding) => binding.file);
  if (files.length === 0) return () => {};
  sweepRunDirs();
  const dir = mkdtempSync(join(tmpdir(), `hushkey-run-${process.pid}-`));
  const cleanup = () => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Still held open by something the command left behind; the next run sweeps it.
    }
  };
  try {
    // The temp directory hands its permissions down to whatever is created in it, and on Windows
    // those can include other accounts; cut the directory off from that before a value goes in.
    restrictToCurrentUser(dir);
    for (const { envVar, name } of files) {
      const value = values.get(name)!;
      const path = join(dir, name);
      // Key files such as OpenSSH private keys are rejected without a final newline.
      writeFileSync(path, value.includes("\n") && !value.endsWith("\n") ? `${value}\n` : value, { mode: 0o600 });
      setEnvEntry(env, envVar, path);
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}

function validateExtraEnv(env: Record<string, string> | undefined, bindings?: Binding[]): Record<string, string> | undefined {
  if (!env) return undefined;
  const validated: Record<string, string> = {};
  const seenUpper = new Map<string, string>();
  const bindingVars = new Map<string, string>();
  if (bindings) {
    for (const b of bindings) {
      bindingVars.set(process.platform === "win32" ? b.envVar.toUpperCase() : b.envVar, b.envVar);
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment variable name "${key}".`);
    }
    if (isBlockedEnv(key)) {
      throw new Error(`Refusing to inject runtime loader variable "${key}".`);
    }
    if (typeof value !== "string") {
      throw new Error(`Environment variable "${key}" must be a string.`);
    }
    if (process.platform === "win32") {
      const upper = key.toUpperCase();
      const prev = seenUpper.get(upper);
      if (prev !== undefined && prev !== key) {
        throw new Error(`Conflicting environment variable names "${prev}" and "${key}" (Windows environment variables are case-insensitive).`);
      }
      seenUpper.set(upper, key);
    }
    const lookupKey = process.platform === "win32" ? key.toUpperCase() : key;
    const conflictingBinding = bindingVars.get(lookupKey);
    if (conflictingBinding !== undefined) {
      throw new Error(`Environment variable "${key}" conflicts with secret binding "${conflictingBinding}".`);
    }
    validated[key] = value;
  }
  return Object.keys(validated).length > 0 ? validated : undefined;
}

function validateCwd(cwd: string): void {
  if (!existsSync(cwd)) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }
  if (!statSync(cwd).isDirectory()) {
    throw new Error(`Working directory is not a directory: ${cwd}`);
  }
}

/** What the user sees when asked to allow a command. */
/**
 * Everything that decides what a run does. `launch` starts a process from this and nothing else,
 * and `approve` has to hand every field to the window (leaving one out does not compile), so a
 * new way to influence the command cannot be added without the user seeing it.
 */
export interface RunInputs {
  /** The command line the shell runs. For a direct spawn this is only how `argv` is displayed. */
  command: string;
  /** Set for a direct spawn without a shell. */
  argv?: string[] | undefined;
  /** Piped to the command; it can be the whole script, so the user sees it and the log keeps it. */
  stdin?: string | undefined;
  /** Extra variables that are not secrets. */
  env?: Record<string, string> | undefined;
  cwd: string;
  /** Empty for a direct spawn. */
  shell: Shell | "";
}

export const RUN_INPUT_KEYS = ["command", "argv", "stdin", "env", "cwd", "shell"] as const satisfies readonly (keyof RunInputs)[];
// Fails to compile when RunInputs gains a field that RUN_INPUT_KEYS (and so the window test that walks it) does not list.
const allRunInputsListed: Exclude<keyof RunInputs, (typeof RUN_INPUT_KEYS)[number]> extends never ? true : never = true;
void allRunInputsListed;

type Every<T> = { [K in keyof Required<T>]: T[K] };

export interface RunContext extends RunInputs {
  client?: string | undefined;
  signal?: AbortSignal | undefined;
  onPhase?: ((phase: "approval" | "running") => void) | undefined;
  /** Whether 15m/1h temporary grants may be reused or issued for this run (defaults to true). */
  allowTemporaryGrants?: boolean | undefined;
}

/** Starts the command `inputs` describes. The only place a run spawns anything. */
function launch(
  inputs: RunInputs,
  env: NodeJS.ProcessEnv,
  how: { stdio: SpawnOptions["stdio"]; utf8Pipes: boolean; hidden?: boolean },
): ChildProcess {
  const { file, args, options } = inputs.argv
    ? { file: inputs.argv[0]!, args: inputs.argv.slice(1), options: { shell: false } as SpawnOptions }
    : shellInvocation(inputs.shell as Shell, inputs.command, how.utf8Pipes);
  const child = spawn(file, args, {
    ...options,
    cwd: inputs.cwd,
    env,
    stdio: how.stdio,
    ...(how.hidden ? { windowsHide: true, detached: process.platform !== "win32" } : {}),
  });
  if (inputs.stdin !== undefined) {
    child.stdin!.on("error", () => {});
    child.stdin!.end(inputs.stdin, "utf8");
  }
  return child;
}

export class NotApprovedError extends Error {}

function unlockReason(client: string | undefined, names: string[], kind: "approved" | "run" | "grant" = "run"): string {
  const who = client?.trim() || "hushkey";
  const en = preferEnglishUi();
  if (names.length === 0) return en ? `${who} · Unlock vault` : `${who} · 解锁密钥库`;
  const summary =
    names.length === 1
      ? names[0]!
      : en
        ? `${names.slice(0, 2).join(", ")}${names.length > 2 ? ` +${names.length - 2}` : ""}`
        : `${names.slice(0, 2).join(", ")}${names.length > 2 ? ` 等 ${names.length} 把` : ""}`;
  if (kind === "approved") {
    return en ? `${who} · Unlock to run approved command (${summary})` : `${who} · 解锁以运行已批准命令 (${summary})`;
  }
  if (kind === "grant") {
    return en ? `${who} · Unlock to verify temporary grant (${summary})` : `${who} · 解锁以验证临时放行 (${summary})`;
  }
  return en ? `${who} · Unlock to run command (${summary})` : `${who} · 解锁以运行命令 (${summary})`;
}

async function inspectApprovalState(
  names: string[],
  scope: { client?: string | undefined; cwd?: string | undefined; signal?: AbortSignal | undefined },
  allowTemporaryGrants = true,
  verifyGrantAad = true,
): Promise<{ stored: Map<string, Awaited<ReturnType<typeof listSecrets>>[number]>; confirmable: string[]; guarded: string[]; granted: boolean }> {
  const stored = new Map((await listSecrets()).map((meta) => [meta.name, meta]));
  const missing = names.filter((name) => !stored.has(name));
  if (missing.length > 0) throw new Error(`Not stored or expired: ${missing.join(", ")}`);

  const reason = unlockReason(scope.client, names, "grant");
  const confirmable: string[] = [];
  const guarded: string[] = [];
  let granted = false;
  const now = Date.now();
  const rawClient = scope.client ?? "";
  const wantClient = formatClientName(rawClient) ?? rawClient;
  const wantCwd = normalizeScopeCwd(scope.cwd ?? ".");
  for (const name of names) {
    const meta = stored.get(name)!;
    if (!meta.confirm) continue;
    confirmable.push(name);
    if (allowTemporaryGrants) {
      if (verifyGrantAad) {
        if (await hasTemporaryAccess(name, scope, scope.signal, reason)) {
          granted = true;
          continue;
        }
      } else if (
        meta.grants?.some(
          (g) =>
            Date.parse(g.until) > now &&
            (g.client === rawClient || g.client === wantClient) &&
            g.cwd === wantCwd,
        )
      ) {
        granted = true;
        continue;
      }
    }
    guarded.push(name);
  }
  return { stored, confirmable, guarded, granted };
}

/**
 * Asks the user before secrets that still require it are used. Approving with "15m" or "1h" grants
 * temporary access for the same client and directory across all guarded secrets shown; "always"
 * clears `confirm` permanently.
 */
async function approve(bindings: Binding[], names: string[], context: RunContext, ask: typeof promptForApproval): Promise<Approval> {
  const allowTemporaryGrants = context.allowTemporaryGrants ?? true;
  const { stored, confirmable, guarded, granted } = await inspectApprovalState(
    names,
    { client: context.client, cwd: context.cwd, signal: context.signal },
    allowTemporaryGrants,
  );
  if (guarded.length === 0) return granted ? "grant" : "none";

  const varsFor = (target: string, file: boolean) => bindings.filter((b) => b.name === target && b.file === file).map((b) => b.envVar);
  context.onPhase?.("approval");
  const shown: Every<RunInputs> = {
    command: context.argv ? displayArgv(context.argv) : context.command,
    argv: context.argv,
    stdin: context.stdin,
    env: context.env,
    cwd: context.cwd,
    shell: context.shell,
  };
  const result = await ask({
    ...shown,
    client: context.client,
    signal: context.signal,
    allowTemporaryGrants,
    secrets: names.map((name) => {
      const fileVars = varsFor(name, true);
      return { name, envVars: varsFor(name, false), ...(fileVars.length > 0 ? { fileVars } : {}), purpose: stored.get(name)!.purpose };
    }),
  });
  if (result.status !== "approved") {
    record({
      event: "denied",
      secrets: names,
      client: context.client,
      command: context.command,
      ...(context.stdin !== undefined ? { stdinSha256: sha256(context.stdin) } : {}),
      cwd: context.cwd,
      shell: context.shell || undefined,
      approval: result.status,
    });
    throw new NotApprovedError(
      result.status === "declined"
        ? "The user declined to run this command with the secrets. Do not retry unless they ask."
        : result.status === "timeout"
          ? "The user did not answer the approval prompt in time."
          : "The request was cancelled before the user answered.",
    );
  }
  const reason = unlockReason(context.client, confirmable, "approved");
  if (result.always) {
    for (const name of confirmable) await updateSecret(name, { confirm: false }, context.signal, reason);
    record({ event: "update", secrets: confirmable, client: context.client, detail: "confirm=false (allowed always)" });
    return "always";
  }
  if (allowTemporaryGrants && result.remember === "15m") {
    await grantTemporaryAccess(confirmable, { client: context.client, cwd: context.cwd }, 15 * 60_000, context.signal, reason);
    return "15m";
  }
  if (allowTemporaryGrants && result.remember === "1h") {
    await grantTemporaryAccess(confirmable, { client: context.client, cwd: context.cwd }, 60 * 60_000, context.signal, reason);
    return "1h";
  }
  return "once";
}

async function prepare(
  specs: string[],
  context: RunContext,
  ask: typeof promptForApproval = promptForApproval,
  parsedBindings?: Binding[],
) {
  const bindings = parsedBindings ?? parseBindings(specs);
  const names = [...new Set(bindings.map((binding) => binding.name))];
  const approval = await approve(bindings, names, context, ask);
  const approvedByUser = approval === "once" || approval === "15m" || approval === "1h" || approval === "always";
  const values = await revealSecrets(names, context.signal, unlockReason(context.client, names, approvedByUser ? "approved" : "run"));
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Never pass hushkey's own control/auth variables to child commands; redact known secrets if echoed.
  const redact = new Map(values);
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (!upper.startsWith("HUSHKEY_")) continue;
    const val = env[key];
    if (upper === "HUSHKEY_PASSPHRASE" && val) redact.set("vault passphrase", val);
    else if (upper === "HUSHKEY_HTTP_TOKEN" && val) redact.set("http bearer token", val);
    delete env[key];
  }
  if (context.env) {
    for (const [key, value] of Object.entries(context.env)) {
      setEnvEntry(env, key, value);
    }
  }
  for (const { envVar, name, file } of bindings) if (!file) setEnvEntry(env, envVar, values.get(name)!);
  const cleanup = writeSecretFiles(bindings, values, env);
  const started = Date.now();
  const scrub = createScrubber(redact);
  /** Writes the run to the activity log; command and stdin are redacted in case a value was pasted into them. */
  const log = (outcome: { exitCode: number | null; timedOut?: boolean; aborted?: boolean }) =>
    record({
      event: "run",
      secrets: names,
      client: context.client,
      command: scrub(context.command),
      ...(context.stdin !== undefined ? { stdin: scrub(context.stdin), stdinSha256: sha256(context.stdin) } : {}),
      cwd: context.cwd,
      shell: context.shell || undefined,
      approval,
      ...outcome,
      ms: Date.now() - started,
    });
  return { env, values: redact, cleanup, log };
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Ends a command and everything it started. Killing only the shell would leave its children
 * running with the secrets in their environment.
 */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    const fallbackKill = () => {
      if (child.exitCode === null) {
        try {
          child.kill();
        } catch {
          // Already exited.
        }
      }
    };
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      const killTimer = setTimeout(() => {
        try {
          killer.kill();
        } catch {
          // Already exited.
        }
        fallbackKill();
      }, 3000);
      killTimer.unref();
      killer.once("error", () => {
        clearTimeout(killTimer);
        fallbackKill();
      });
      killer.once("exit", () => {
        clearTimeout(killTimer);
        fallbackKill();
      });
      killer.unref();
    } catch {
      fallbackKill();
    }
  } else {
    try {
      // The child leads its own process group (spawned detached), so this reaches its descendants.
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

const activeRuns = new Set<Promise<void>>();

/** Waits for all in-flight `runCaptured` calls to finish temp-file cleanup and audit logging, up to `timeoutMs`. */
export async function waitForActiveRuns(timeoutMs = 4000): Promise<void> {
  if (activeRuns.size === 0) return;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (activeRuns.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, remaining);
      timer.unref();
    });
    const snapshot = Array.from(activeRuns);
    await Promise.race([Promise.allSettled(snapshot).then(() => undefined), timeout]);
    if (timer) clearTimeout(timer);
  }
}

/**
 * Shows an argument list so each argument's boundaries are unambiguous: plain arguments as they
 * are, anything else in double quotes with JSON escaping.
 */
export function displayArgv(argv: string[]): string {
  return argv.map((arg) => (/^[\w@%+=:,./\\-]+$/u.test(arg) ? arg : JSON.stringify(arg))).join(" ");
}

/** Incrementally decodes UTF-8, redacts split secrets, and retains a head+tail split (20% head, 80% tail). */
export function createBoundedOutput(secrets: Map<string, string>, limit = OUTPUT_LIMIT) {
  const decoder = new StringDecoder("utf8");
  const scrubber = createStreamScrubber(secrets);
  const headCap = Math.min(20_000, Math.floor(limit * 0.2));
  const tailCap = limit - headCap;
  let head = "";
  let tail = "";
  let truncatedBytes = 0;
  const append = (redacted: string) => {
    if (!redacted) return;
    let rest = redacted;
    if (head.length < headCap) {
      const take = headCap - head.length;
      head += rest.slice(0, take);
      rest = rest.slice(take);
    }
    if (!rest) return;
    const combined = tail + rest;
    if (combined.length <= tailCap) {
      tail = combined;
      return;
    }
    const overflow = combined.slice(0, combined.length - tailCap);
    truncatedBytes += Buffer.byteLength(overflow, "utf8");
    tail = combined.slice(-tailCap);
  };
  return {
    push(chunk: Buffer) {
      append(scrubber.push(decoder.write(chunk)));
    },
    finish(): string {
      append(scrubber.push(decoder.end()) + scrubber.end());
      if (truncatedBytes === 0) return head + tail;
      return `${head}\n[... truncated ${truncatedBytes} bytes ...]\n${tail}`;
    },
  };
}

export interface RunResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  hint?: string;
}

export interface DryRunResult {
  dryRun: true;
  ready: true;
  needsApproval: boolean;
  guardedSecrets: string[];
  shell: string;
  cwd: string;
}

export interface RunCapturedOptions {
  command?: string | undefined;
  argv?: string[] | undefined;
  stdin?: string | undefined;
  env?: Record<string, string> | undefined;
  secrets: string[];
  shell?: Shell | undefined;
  cwd?: string | undefined;
  timeoutSeconds?: number | undefined;
  client?: string | undefined;
  dryRun?: boolean | undefined;
  /** Whether 15m/1h temporary grants may be reused or issued for this run (defaults to true). */
  allowTemporaryGrants?: boolean | undefined;
  onPhase?: ((phase: "approval" | "running") => void) | undefined;
  /** Stops the approval prompt or the running command when the caller gives up. */
  signal?: AbortSignal | undefined;
  /** Replaces the approval window; for tests. */
  ask?: typeof promptForApproval;
}

/** Runs a shell command or direct argv with secrets in its environment and returns redacted output. */
export async function runCaptured(options: RunCapturedOptions & { dryRun: true }): Promise<DryRunResult>;
export async function runCaptured(options: RunCapturedOptions & { dryRun?: false | undefined }): Promise<RunResult>;
export async function runCaptured(options: RunCapturedOptions): Promise<RunResult | DryRunResult>;
export async function runCaptured(options: RunCapturedOptions): Promise<RunResult | DryRunResult> {
  const hasCommand = options.command !== undefined;
  const hasArgv = options.argv !== undefined;
  if (hasCommand === hasArgv) {
    throw new Error(hasCommand ? "Provide either command or argv, not both." : "Provide either command or argv.");
  }
  let commandText: string;
  let directArgv: string[] | undefined;
  if (hasArgv) {
    if (!Array.isArray(options.argv) || options.argv.length === 0 || !options.argv[0]?.trim()) {
      throw new Error("argv must be a non-empty array with an executable as argv[0].");
    }
    directArgv = options.argv;
    commandText = displayArgv(directArgv);
  } else {
    if (typeof options.command !== "string" || !options.command.trim()) {
      throw new Error("command must be a non-empty string.");
    }
    commandText = options.command;
  }

  // Pre-approval validation: fail cleanly before popping any window.
  const cwd = resolve(options.cwd ?? process.cwd());
  validateCwd(cwd);
  const shell = options.shell ?? defaultShell();
  // Resolved here only to fail on a missing shell before any window opens.
  if (!directArgv) shellInvocation(shell, commandText, true);
  const bindings = parseBindings(options.secrets);
  const extraEnv = validateExtraEnv(options.env, bindings);
  const inputs: RunInputs = {
    command: commandText,
    ...(directArgv ? { argv: directArgv } : {}),
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(extraEnv ? { env: extraEnv } : {}),
    cwd,
    shell: directArgv ? "" : shell,
  };
  const names = [...new Set(bindings.map((binding) => binding.name))];
  const allowTemporaryGrants = options.allowTemporaryGrants ?? true;

  if (options.dryRun) {
    const { guarded } = await inspectApprovalState(names, { client: options.client, cwd, signal: options.signal }, allowTemporaryGrants, false);
    return {
      dryRun: true,
      ready: true,
      needsApproval: guarded.length > 0,
      guardedSecrets: guarded,
      shell: directArgv ? "direct" : shell,
      cwd,
    };
  }

  let resolveRunDone!: () => void;
  const runDone = new Promise<void>((resolveDone) => {
    resolveRunDone = resolveDone;
  });
  activeRuns.add(runDone);
  try {
    const { signal } = options;
    const { env, values, cleanup, log } = await prepare(
      options.secrets,
      { ...inputs, client: options.client, signal, onPhase: options.onPhase, allowTemporaryGrants },
      options.ask,
      bindings,
    );
    const started = Date.now();
    let logged = false;
    const logOnce = (outcome: { exitCode: number | null; timedOut?: boolean; aborted?: boolean }) => {
      if (logged) return;
      logged = true;
      log(outcome);
    };
    try {
      options.onPhase?.("running");
      if (signal?.aborted) {
        logOnce({ exitCode: null, timedOut: false, aborted: true });
        return { exitCode: null, timedOut: false, aborted: true, durationMs: 0, stdout: "", stderr: "" };
      }
      const child = launch(inputs, env, { stdio: [inputs.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"], utf8Pipes: true, hidden: true });
      const stdout = createBoundedOutput(values);
      const stderr = createBoundedOutput(values);
      child.stdout!.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr!.on("data", (chunk: Buffer) => stderr.push(chunk));
      let timedOut = false;
      let aborted = false;
      const stop = () => {
        killTree(child);
        // If the shell had already exited and something it left behind holds the pipes, stop waiting.
        child.stdout!.destroy();
        child.stderr!.destroy();
      };
      const onAbort = () => {
        aborted = true;
        stop();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, (options.timeoutSeconds ?? 120) * 1000);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      const exitCode = await new Promise<number | null>((resolvePromise, reject) => {
        child.on("error", (err) => {
          logOnce({ exitCode: null, timedOut, ...(aborted ? { aborted: true } : {}) });
          reject(err);
        });
        child.on("close", (code) => resolvePromise(code));
      }).finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      });
      logOnce({ exitCode, timedOut, ...(aborted ? { aborted: true } : {}) });
      const hint =
        !directArgv && shell === "powershell" && exitCode !== 0 && exitCode !== null && !timedOut && !aborted && /(?:&&|\|\|)/.test(commandText)
          ? "Windows PowerShell 5.1 does not support && or || chaining. Omit shell to use pwsh (PowerShell 7), or separate commands with ';'."
          : undefined;
      return {
        exitCode,
        timedOut,
        aborted,
        durationMs: Date.now() - started,
        stdout: stdout.finish(),
        stderr: stderr.finish(),
        ...(hint ? { hint } : {}),
      };
    } finally {
      cleanup();
    }
  } finally {
    activeRuns.delete(runDone);
    resolveRunDone();
  }
}

/**
 * Runs a command for the CLI, streaming output piece by piece through the redactor.
 * One argument runs through a shell (so `$NAME` expands inside it); several run directly.
 */
export async function runStreaming(options: { argv: string[]; secrets: string[]; shell?: Shell | undefined; raw?: boolean }): Promise<number> {
  const direct = options.argv.length > 1;
  const shell = options.shell ?? defaultShell();
  if (!direct) shellInvocation(shell, options.argv[0]!, !options.raw);
  const inputs: RunInputs = {
    command: direct ? displayArgv(options.argv) : options.argv[0]!,
    ...(direct ? { argv: options.argv } : {}),
    cwd: resolve(process.cwd()),
    shell: direct ? "" : shell,
  };
  const { env, values, cleanup, log } = await prepare(options.secrets, { ...inputs, client: "hushkey CLI" });
  let logged = false;
  const logOnce = (outcome: { exitCode: number | null; timedOut?: boolean; aborted?: boolean }) => {
    if (logged) return;
    logged = true;
    log(outcome);
  };
  let child: ChildProcess;
  try {
    child = launch(inputs, env, { stdio: options.raw ? "inherit" : ["inherit", "pipe", "pipe"], utf8Pipes: !options.raw });
  } catch (error) {
    logOnce({ exitCode: null });
    cleanup();
    throw error;
  }
  const onSignal = () => killTree(child);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  if (!options.raw) {
    for (const [stream, sink] of [[child.stdout!, process.stdout], [child.stderr!, process.stderr]] as const) {
      const scrubber = createStreamScrubber(values);
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        const text = scrubber.push(chunk);
        if (text) sink.write(text);
      });
      stream.on("end", () => {
        const text = scrubber.end();
        if (text) sink.write(text);
      });
    }
  }
  return new Promise<number>((resolvePromise, reject) => {
    child.on("error", (err) => {
      logOnce({ exitCode: null });
      reject(err);
    });
    child.on("close", (code) => {
      logOnce({ exitCode: code });
      resolvePromise(code ?? 1);
    });
  }).finally(() => {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    cleanup();
  });
}
