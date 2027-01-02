import { isAbsolute } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { readActivity, record } from "./audit.js";
import { formatClientName, parentProcessName, resolveClientName } from "./clients.js";
import { pinAssets, preferEnglishUi, promptForSecret, promptForSecrets } from "./dialog.js";
import { latestBackup, staleVaultCopies } from "./doctor.js";
import { changeDetails, removeSecrets, renameWithConsent } from "./guard.js";
import { runtimePqcCapabilities } from "./pqc.js";
import { availableShells, defaultShell, runCaptured, SHELLS } from "./runner.js";
// Deleting, renaming and editing go through guard.js, which asks where asking is due; this file never calls those vault functions itself.
import {
  EXPIRY_CHOICES,
  expiryToDate,
  getMeta,
  groupKey,
  hasCachedKey,
  isUnlockedCached,
  listSecrets,
  needsInteractiveUnlock,
  normalizeGroup,
  normalizeName,
  normalizeScopeCwd,
  relock,
  revokeAllTemporaryAccess,
  revokeTemporaryAccess,
  searchSecrets,
  setSecret,
  setSecrets,
  vaultLockMode,
  vaultStatus,
  type LockMode,
  type SecretMeta,
} from "./vault.js";
import { VERSION } from "./version.js";

const INSTRUCTIONS = `hushkey lets you use the user's secrets (API keys, tokens, passwords) without ever seeing them.

- Never ask the user to paste a secret into the chat, and never read secret values from files into the conversation.
- When these MCP tools are available, never invoke \`hushkey run\` through a shell tool; always call \`run_with_secrets\` instead so approvals keep progress heartbeats, cancellation works cleanly, and shell quoting does not corrupt arguments.
- When a task needs a credential, call \`list_secrets\` with \`query\` or \`names\` (the unfiltered list is long). If it is missing, call \`request_secret\`, or \`request_secrets\` for a set that belongs together (an access key and its secret key): a window opens on the user's screen, they enter the values there, and you get back only the names.
- To change a purpose, group, lifetime or name without touching the value, call \`update_secret\`. \`duplicateOf\` in the list names other secrets holding the same value.
- To move a .env file or a JSON object of secrets into hushkey, run \`hushkey import-env <file> --dry-run\` and then without \`--dry-run\` in a shell tool. It reads the file itself and prints names only; do not read the file into the conversation and do not loop over \`hushkey set\`.
- To use secrets, call \`run_with_secrets\`. Keep commands short and readable, and say in chat what you are about to run. Leave \`shell\` unset to use the default shell (${defaultShell()}, strongly preferred over legacy Windows PowerShell 5.1). Prefer \`argv\` (direct spawn, zero shell escaping), \`stdin\` (for passing scripts or JSON to \`python -\` / \`node -\`), or a scratch file over inline \`python -c\` / \`node -e\`. The user reads \`stdin\` in the approval window and it is kept in the activity log, so keep such scripts short.
- Pass an explicit, consistent \`cwd\` so 15m/1h approval grants are reused across calls in the same workspace. Pass non-secret config via \`env\` instead of prefixing assignments in the command string.
- In shell mode, reference secrets as environment variables (PowerShell: \`$env:NAME\`, bash/sh: \`$NAME\`, cmd: \`!NAME!\`; avoid \`%NAME%\`). For key files or JSON credentials, bind \`ENV_VAR=@NAME\` to inject a private temporary file path that is deleted automatically after the command exits. Output is redacted before you see it.
- Use \`dryRun: true\` to validate bindings, \`cwd\`, \`shell\`, and whether approval is required without popping a window. Use \`recent_activity\` to inspect recent sanitized runs or denials.
- Use \`vault_status\` for a zero-unlock overview of lock mode, groups, duplicates, upcoming expiries, grants, and backup hygiene. Use \`list_grants\` to inspect active temporary approvals, \`revoke_grant\` to revoke them early, and \`lock_vault\` to wipe any in-memory unlocked key immediately.
- Do not try to print, encode, or otherwise extract a secret value.`;

function text(payload: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2) }], isError };
}

function failure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  // Tell the agent the next step instead of leaving it to guess.
  return text(message.startsWith("Not stored or expired") ? `${message}. Call request_secret to ask the user for it.` : message, true);
}

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/**
 * Sends progress while waiting on user approval or command execution. Clients that reset their
 * request timeout on progress keep waiting instead of giving up prematurely.
 */
async function whileWaiting<T>(extra: Extra, work: () => Promise<T>, message: () => string = () => "Waiting for the user"): Promise<T> {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) return work();
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout>;
  const beat = () => {
    extra
      .sendNotification({
        method: "notifications/progress",
        params: { progressToken, progress: Math.round((Date.now() - started) / 1000), message: message() },
      })
      .catch(() => {});
    timer = setTimeout(beat, 5000);
  };
  timer = setTimeout(beat, 1000);
  try {
    return await work();
  } finally {
    clearTimeout(timer);
  }
}

const NOTES = {
  declined: "The user declined. Do not ask again unless they say so.",
  timeout: "The user did not respond in time.",
  cancelled: "The request was cancelled.",
};

/** On Windows, rejects drive-relative paths such as `/foo` or `\foo` that `path.isAbsolute()` accepts. */
export function isStrictAbsolutePath(p: string): boolean {
  if (process.platform === "win32") {
    return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]+[\\/][^\\]+/.test(p);
  }
  return isAbsolute(p);
}

function composeSignal(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (!a) return b;
  if (!b) return a;
  return AbortSignal.any([a, b]);
}

function storeUnlockReason(client: string | undefined, names: string[]): string {
  const who = client?.trim() || "MCP";
  const en = preferEnglishUi();
  if (names.length <= 1) {
    const label = names[0] ?? "secret";
    return en ? `${who} · Unlock to save ${label}` : `${who} · 解锁以保存 ${label}`;
  }
  const preview = `${names.slice(0, 2).join(", ")}${names.length > 2 ? "..." : ""}`;
  return en
    ? `${who} · Unlock to save ${names.length} secrets (${preview})`
    : `${who} · 解锁以保存 ${names.length} 把密钥 (${preview})`;
}

function revokeUnlockReason(client: string | undefined, name?: string): string {
  const who = client?.trim() || "MCP";
  const en = preferEnglishUi();
  if (name) {
    return en ? `${who} · Unlock to revoke grant (${name})` : `${who} · 解锁以撤销放行 (${name})`;
  }
  return en ? `${who} · Unlock to revoke all temporary grants` : `${who} · 解锁以撤销全部临时放行`;
}

export interface HushkeyMcpServerOptions {
  /** Require an explicit absolute `cwd` on `run_with_secrets` (used by shared HTTP mode so commands never fall back to the server's own directory). */
  requireCwd?: boolean | undefined;
  /** Whether 15m/1h temporary grants may be reused or issued for this caller (defaults to true; false for unidentified HTTP clients). */
  allowTemporaryGrants?: boolean | (() => boolean) | undefined;
  /** Optional external abort signal (e.g. from HTTP cancellation or graceful shutdown) combined with MCP request signals. */
  signal?: AbortSignal | undefined;
}

export function createHushkeyMcpServer(
  getClientName: () => Promise<string | undefined>,
  options?: HushkeyMcpServerOptions,
): McpServer {
  const requireCwd = options?.requireCwd === true;
  const externalSignal = options?.signal;
  const canUseTemporaryGrants = (): boolean => {
    if (typeof options?.allowTemporaryGrants === "function") return options.allowTemporaryGrants();
    return options?.allowTemporaryGrants ?? true;
  };
  const instructions = requireCwd
    ? `${INSTRUCTIONS}\n- In HTTP mode, always pass an explicit absolute \`cwd\` to \`run_with_secrets\`; omitting \`cwd\` fails instead of using the server's directory.`
    : INSTRUCTIONS;
  const server = new McpServer({ name: "hushkey", version: VERSION }, { instructions });
  const clientName = getClientName;

  server.registerTool(
    "request_secret",
    {
      title: "Ask the user for a secret",
      description:
        "Opens a window on the user's screen asking for a secret value, stores it encrypted, and returns only its name. Blocks until the user saves, declines, or the prompt times out. If the name is already stored, returns without prompting unless replace is true.",
      inputSchema: {
        name: z.string().describe("Secret name, also used as the environment variable name, e.g. CLOUDFLARE_API_TOKEN. Normalized to UPPER_SNAKE_CASE."),
        purpose: z.string().min(1).max(500).describe("One sentence the user reads in the window: what you will do with it, e.g. 'Update DNS records for example.com'. Write it in the user's language."),
        group: z.string().max(40).optional().describe("Optional group label stored on the secret, e.g. 'cloudflare'."),
        hint: z.string().max(80).optional().describe("Optional placeholder hint about the expected format, e.g. 'starts with sk-'."),
        expires: z
          .enum(EXPIRY_CHOICES)
          .default("never")
          .describe("Suggested lifetime; the user can change it in the window. A secret past its lifetime is deleted, so pass a short one only for throwaway credentials."),
        replace: z.boolean().default(false).describe("Ask again even if a secret with this name exists, e.g. when the stored one was rejected."),
        timeoutSeconds: z.number().int().min(30).max(900).default(300).describe("How long to wait for the user."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ name: rawName, purpose, group, hint, expires, replace, timeoutSeconds }, extra) => {
      try {
        const name = normalizeName(rawName);
        const existing = await getMeta(name);
        if (existing && !replace) return text({ status: "already_stored", ...existing });
        const client = await clientName();
        const signal = composeSignal(extra.signal, externalSignal);
        let storedMeta: SecretMeta | undefined;
        const result = await whileWaiting(
          extra,
          () =>
            promptForSecret({
              name,
              purpose,
              group,
              hint,
              client,
              expires,
              replacing: Boolean(existing),
              timeoutSeconds,
              signal,
              onSubmit: async ({ value, expires: chosenExpires, confirm }, submitSignal) => {
                storedMeta = await setSecret(name, value, {
                  purpose,
                  group,
                  client,
                  expiresAt: expiryToDate(chosenExpires),
                  confirm,
                  signal: submitSignal,
                  reason: storeUnlockReason(client, [name]),
                });
                record({ event: "store", secrets: [name], client });
              },
            }),
          () => "Waiting for user input",
        );
        if (result.status !== "submitted") return text({ status: result.status, name, note: NOTES[result.status] });
        const meta = storedMeta ?? (await getMeta(name));
        return text({ status: "stored", ...meta });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "list_secrets",
    {
      title: "List stored secrets",
      description:
        "Lists stored secret names with purpose, group, whether use needs approval, expiry, active grants and duplicateOf (other names holding the same value), plus defaultShell and availableShells. Filter with names, query or group; pass cwd to get grantedForScope, verbose for timestamps. Never returns secret values.",
      inputSchema: {
        names: z.array(z.string()).optional().describe("Optional list of secret names to check (normalized to UPPER_SNAKE_CASE)."),
        query: z.string().optional().describe("Optional case-insensitive filter over name, purpose and group. One word works best, e.g. 'cloudflare'; with several words, entries matching all of them come first, then entries matching any."),
        cwd: z.string().optional().describe("Optional working directory to check active grant coverage for the calling client and directory."),
        group: z.string().optional().describe("Optional group label to list, e.g. 'cloudflare'."),
        verbose: z.boolean().optional().describe("Also return client, createdAt, updatedAt and lastUsedAt. Off by default to keep the list short."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ names, query, cwd, group, verbose }) => {
      try {
        let secrets: SecretMeta[] = await listSecrets();
        if (group !== undefined) {
          const wantedGroup = (normalizeGroup(group) ?? "").toLowerCase();
          secrets = secrets.filter((s) => (s.group ?? "").toLowerCase() === wantedGroup);
        }
        if (names && names.length > 0) {
          const wanted = new Set(names.map((raw) => raw.trim().replace(/[\s-]+/g, "_").toUpperCase()));
          secrets = secrets.filter((s) => wanted.has(s.name));
        }
        if (query && query.trim()) {
          secrets = searchSecrets(secrets, query);
        }
        // Names, purposes and what gates their use; the bookkeeping fields only on request.
        const brief = (s: SecretMeta) =>
          verbose
            ? s
            : {
                name: s.name,
                ...(s.purpose ? { purpose: s.purpose } : {}),
                ...(s.group ? { group: s.group } : {}),
                confirm: s.confirm,
                ...(s.expiresAt ? { expiresAt: s.expiresAt } : {}),
                ...(s.grants ? { grants: s.grants } : {}),
                ...(s.duplicateOf ? { duplicateOf: s.duplicateOf } : {}),
              };
        const payload: Record<string, unknown> = {
          defaultShell: defaultShell(),
          availableShells: availableShells(),
        };
        if (cwd !== undefined) {
          const trimmedCwd = cwd.trim();
          if (requireCwd && trimmedCwd.length > 0 && !isStrictAbsolutePath(trimmedCwd)) {
            return text(`cwd must be an absolute path in HTTP mode (received "${trimmedCwd}").`, true);
          }
          if (requireCwd && trimmedCwd.length === 0) {
            return text("cwd must be a non-empty absolute path in HTTP mode.", true);
          }
          const client = (await clientName()) ?? "";
          const scopeCwd = normalizeScopeCwd(trimmedCwd || cwd);
          const allowGrants = canUseTemporaryGrants();
          const withScope = secrets.map((s) => {
            const grantedForScope = !s.confirm || (allowGrants && Boolean(s.grants?.some((g) => g.client === client && g.cwd === scopeCwd)));
            return { ...brief(s), grantedForScope };
          });
          payload.secrets = withScope;
          payload.grantedForScope = withScope.filter((s) => s.grantedForScope).map((s) => s.name);
        } else {
          payload.secrets = secrets.map(brief);
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], isError: false };
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "run_with_secrets",
    {
      title: "Run a command with secrets",
      description: `Runs a command (via shell) or direct argv (shell: false, zero shell escaping) with secrets injected as environment variables or temp files, and returns exit code and redacted output. Always use this tool instead of \`hushkey run\` via a shell tool. Prefer \`argv\`/\`stdin\` or a scratch file over inline \`python -c\`/\`node -e\`, omit \`shell\` to use the default (${defaultShell()}, strongly preferred over legacy powershell 5.1 on Windows), and pass an explicit consistent \`cwd\` to reuse 15m/1h grants. Unless auto-allowed or granted, a window shows the exact command and waits for approval; if declined, do not retry.`,
      inputSchema: {
        command: z
          .string()
          .min(1)
          .optional()
          .describe("Shell command line (mutually exclusive with argv). Reference secrets as environment variables, e.g. $env:CF_TOKEN in pwsh."),
        argv: z
          .array(z.string())
          .min(1)
          .optional()
          .describe("Direct executable and arguments spawned with shell: false (mutually exclusive with command; zero shell quoting issues). Example: ['python', '-'] paired with stdin."),
        stdin: z
          .string()
          .optional()
          .describe("Optional UTF-8 string piped to the child's stdin and closed cleanly (e.g. a Python/Node script or JSON request body)."),
        env: z
          .record(z.string(), z.string())
          .optional()
          .describe("Optional non-secret environment variables (runtime loader variables are blocked). Shown in the approval prompt."),
        secrets: z
          .array(z.string())
          .min(1)
          .describe(
            "Secrets to inject. NAME sets $NAME; ENV_VAR=NAME sets a differently named variable, e.g. CLOUDFLARE_API_TOKEN=CF_TOKEN; ENV_VAR=@NAME writes the value to a private temporary file and sets ENV_VAR to its path, e.g. GOOGLE_APPLICATION_CREDENTIALS=@GCP_SERVICE_ACCOUNT.",
          ),
        shell: z
          .enum(SHELLS)
          .optional()
          .describe(`Shell for command mode (pwsh, powershell, bash, cmd, sh). Omit to use default (${defaultShell()}, strongly preferred over legacy powershell 5.1 on Windows). Ignored when argv is set.`),
        cwd: requireCwd
          ? z.string().min(1).describe("Absolute working directory (required in HTTP mode so commands do not fall back to the server's own directory).")
          : z.string().optional().describe("Working directory. Pass explicitly and consistently so 15m/1h approval grants are reused across calls."),
        timeoutSeconds: z.number().int().min(1).max(3600).default(120),
        dryRun: z
          .boolean()
          .optional()
          .describe("Validate command/argv, cwd, shell, bindings, env, and approval requirements without popping a window or spawning anything."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const hasCommand = args.command !== undefined;
        const hasArgv = args.argv !== undefined;
        if (hasCommand === hasArgv) {
          return text(hasCommand ? "Provide either command or argv, not both." : "Provide either command or argv.", true);
        }
        let resolvedArgs = args;
        if (requireCwd) {
          const rawCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
          if (!rawCwd) {
            return text("cwd is required in HTTP mode. Pass an explicit absolute working directory so commands do not run in the server's own directory.", true);
          }
          if (!isStrictAbsolutePath(rawCwd)) {
            return text(`cwd must be an absolute path in HTTP mode (received "${rawCwd}").`, true);
          }
          resolvedArgs = { ...args, cwd: rawCwd };
        }
        const client = await clientName();
        const allowTemporaryGrants = canUseTemporaryGrants();
        const signal = composeSignal(extra.signal, externalSignal);
        if (resolvedArgs.dryRun) {
          return text(await runCaptured({ ...resolvedArgs, dryRun: true, client, allowTemporaryGrants, signal }));
        }
        let phaseMessage = "Running command";
        return text(
          await whileWaiting(
            extra,
            () =>
              runCaptured({
                ...resolvedArgs,
                client,
                allowTemporaryGrants,
                signal,
                onPhase: (phase) => {
                  phaseMessage = phase === "approval" ? "Waiting for user approval" : "Running command";
                },
              }),
            () => phaseMessage,
          ),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "recent_activity",
    {
      title: "Inspect recent secret activity",
      description: "Returns recent activity log entries (newest first), optionally filtered by secret name. Approved runs scrub command/stdin before logging; declined runs log stdinSha256 only (never stdin text) and record the submitted command string as passed.",
      inputSchema: {
        name: z.string().optional().describe("Optional secret name to filter by (normalized to UPPER_SNAKE_CASE)."),
        limit: z.number().int().min(1).max(50).default(10).describe("Maximum number of entries to return (default 10, max 50)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ name, limit }) => {
      try {
        const normalized = name ? normalizeName(name) : undefined;
        const activities = readActivity({ name: normalized, limit }).map((e) => ({
          at: e.at,
          event: e.event,
          secrets: e.secrets,
          ...(e.client !== undefined ? { client: e.client } : {}),
          ...(e.command !== undefined ? { command: e.command } : {}),
          ...(e.stdin !== undefined ? { stdin: e.stdin } : {}),
          ...(e.stdinSha256 !== undefined ? { stdinSha256: e.stdinSha256 } : {}),
          ...(e.detail !== undefined ? { detail: e.detail } : {}),
          ...(e.cwd !== undefined ? { cwd: e.cwd } : {}),
          ...(e.shell !== undefined ? { shell: e.shell } : {}),
          ...(e.approval !== undefined ? { approval: e.approval } : {}),
          ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}),
          ...(e.timedOut !== undefined ? { timedOut: e.timedOut } : {}),
          ...(e.aborted !== undefined ? { aborted: e.aborted } : {}),
          ...(e.ms !== undefined ? { ms: e.ms } : {}),
        }));
        return text({ activities });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "delete_secret",
    {
      title: "Delete a secret",
      description: "Deletes a stored secret after the user confirms in a window. Use when the user asks, or when you are done with a short-lived secret.",
      inputSchema: { name: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }, extra) => {
      try {
        const normalized = normalizeName(name);
        const client = await clientName();
        const signal = composeSignal(extra.signal, externalSignal);
        // Whether a secret may be used without asking says nothing about whether it may be thrown away: this always asks.
        const { decision, deleted } = await whileWaiting(
          extra,
          () => removeSecrets([normalized], { client, signal }),
          () => "Waiting for user approval",
        );
        if (decision !== "approved") return text({ name: normalized, deleted: false, status: decision, note: NOTES[decision] }, true);
        return text({ name: normalized, deleted: deleted.length > 0 });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "request_secrets",
    {
      title: "Ask the user for several secrets at once",
      description:
        "Opens one window asking for a set of secrets that belong together (an access key and its secret key, several keys of one provider), stores what the user fills in, and returns only the names. Names already stored are left alone unless replace is true. Boxes the user leaves empty come back under skipped.",
      inputSchema: {
        purpose: z.string().min(1).max(500).describe("One sentence the user reads as the window's heading: what the set is for. Write it in the user's language."),
        secrets: z
          .array(
            z.object({
              name: z.string().describe("Secret name, normalized to UPPER_SNAKE_CASE."),
              purpose: z.string().max(200).optional().describe("Optional short note shown above this one box, and stored as its purpose."),
              hint: z.string().max(80).optional().describe("Optional placeholder about the expected format."),
            }),
          )
          .min(1)
          .max(8),
        group: z.string().max(40).optional().describe("Optional group label stored on all of them, e.g. 'r2'."),
        expires: z.enum(EXPIRY_CHOICES).default("never").describe("Suggested lifetime; the user can change it in the window."),
        replace: z.boolean().default(false).describe("Ask again for names that are already stored."),
        timeoutSeconds: z.number().int().min(30).max(900).default(300).describe("How long to wait for the user."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ purpose, secrets, group, expires, replace, timeoutSeconds }, extra) => {
      try {
        const stored = new Map((await listSecrets()).map((meta) => [meta.name, meta]));
        const seen = new Set<string>();
        const asked: { name: string; purpose?: string | undefined; hint?: string | undefined; replacing: boolean }[] = [];
        const alreadyStored: string[] = [];
        for (const item of secrets) {
          const name = normalizeName(item.name);
          if (seen.has(name)) continue;
          seen.add(name);
          if (stored.has(name) && !replace) alreadyStored.push(name);
          else asked.push({ name, purpose: item.purpose, hint: item.hint, replacing: stored.has(name) });
        }
        if (asked.length === 0) return text({ status: "already_stored", already_stored: alreadyStored });
        const client = await clientName();
        const signal = composeSignal(extra.signal, externalSignal);
        let outcome: Awaited<ReturnType<typeof setSecrets>> | undefined;
        const result = await whileWaiting(
          extra,
          () =>
            promptForSecrets({
              purpose,
              group,
              items: asked,
              client,
              expires,
              timeoutSeconds,
              signal,
              onSubmit: async ({ values, expires: chosenExpires, confirm }, submitSignal) => {
                const expiresAt = expiryToDate(chosenExpires);
                const filled = asked.filter((item) => values[item.name] !== undefined);
                outcome = await setSecrets(
                  filled.map((item) => ({
                    name: item.name,
                    value: values[item.name]!,
                    purpose: item.purpose ?? purpose,
                    group,
                    client,
                    expiresAt,
                    confirm,
                  })),
                  {
                    signal: submitSignal,
                    reason: storeUnlockReason(
                      client,
                      filled.map((item) => item.name),
                    ),
                  },
                );
                const names = [...outcome.added, ...outcome.replaced];
                record({ event: "store", secrets: names, client });
              },
            }),
          () => "Waiting for user input",
        );
        if (result.status !== "submitted") return text({ status: result.status, note: NOTES[result.status], already_stored: alreadyStored });
        const names = outcome ? [...outcome.added, ...outcome.replaced] : [];
        const duplicates = outcome?.duplicates ?? {};
        return text({
          status: "stored",
          stored: names,
          skipped: asked.filter((item) => result.values[item.name] === undefined).map((item) => item.name),
          already_stored: alreadyStored,
          ...(Object.keys(duplicates).length > 0 ? { duplicates } : {}),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "update_secret",
    {
      title: "Change a secret's details",
      description:
        "Changes a stored secret's purpose, group, lifetime or name without touching or reading its value. Renaming, and a lifetime shorter than the current one (the secret is deleted when it ends), open a window for the user to confirm; the rest applies at once. It can turn approval before use on, never off.",
      inputSchema: {
        name: z.string().describe("The secret to change."),
        purpose: z.string().max(500).optional().describe("New purpose text; an empty string clears it."),
        group: z.string().max(40).optional().describe("New group label; an empty string clears it."),
        expires: z.enum(EXPIRY_CHOICES).optional().describe("New lifetime, counted from now."),
        confirm: z.literal(true).optional().describe("Pass true to require approval before each use."),
        newName: z.string().optional().describe("Rename to this (normalized to UPPER_SNAKE_CASE). Fails if the new name is taken."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name, purpose, group, expires, confirm, newName }, extra) => {
      try {
        const current = normalizeName(name);
        const targetNewName = newName !== undefined ? normalizeName(newName) : undefined;
        if (targetNewName !== undefined && targetNewName !== current) {
          // Validate source presence and target availability before mutating details.
          if (!(await getMeta(current))) throw new Error(`Not stored or expired: ${current}`);
          if (await getMeta(targetNewName)) throw new Error(`${targetNewName} already exists.`);
        }
        const actor = { client: await clientName(), signal: composeSignal(extra.signal, externalSignal) };
        const outcome = await whileWaiting(
          extra,
          async () => {
            const edit = await changeDetails(current, { purpose, group, expires, confirm }, actor);
            if (edit.decision !== "approved") {
              return { denied: true as const, payload: { status: edit.decision, name: current, note: NOTES[edit.decision] } };
            }
            let finalName = current;
            if (targetNewName !== undefined) {
              const renamed = await renameWithConsent(current, targetNewName, actor);
              if (renamed.decision !== "approved") {
                return {
                  denied: true as const,
                  payload: {
                    status: renamed.decision,
                    name: current,
                    changed: edit.changed,
                    note: `The rename was not approved. ${NOTES[renamed.decision]}`,
                  },
                };
              }
              finalName = renamed.name;
            }
            return { denied: false as const, name: finalName };
          },
          () => "Waiting for user approval",
        );
        if (outcome.denied) return text(outcome.payload, true);
        return text({ status: "updated", ...(await getMeta(outcome.name)) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "vault_status",
    {
      title: "Inspect vault status",
      description:
        "Returns a zero-unlock, zero-plaintext structured status report covering lock mode, cached unlock state, secret counts, groups, duplicate sets, secrets expiring within 7 days, active grant count, backup freshness, stale copies, PQC readiness, and available shells.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      try {
        const secrets = await listSecrets();
        const status = vaultStatus();
        const now = Date.now();
        const soonCutoff = now + 7 * 86_400_000;

        const groupCounts = new Map<string, { group: string; count: number }>();
        let ungroupedCount = 0;
        const seenDupeGroups = new Set<string>();
        const duplicateGroups: string[][] = [];
        const expiringSoon: Array<{ name: string; expiresAt: string }> = [];
        let activeGrantsCount = 0;

        for (const s of secrets) {
          const group = normalizeGroup(s.group);
          if (group) {
            const key = groupKey(group);
            const existing = groupCounts.get(key);
            if (existing) existing.count++;
            else groupCounts.set(key, { group, count: 1 });
          } else {
            ungroupedCount++;
          }

          if (s.duplicateOf && s.duplicateOf.length > 0) {
            const members = [...new Set([s.name, ...s.duplicateOf])].sort((a, b) => a.localeCompare(b));
            const key = members.join("\0");
            if (!seenDupeGroups.has(key)) {
              seenDupeGroups.add(key);
              duplicateGroups.push(members);
            }
          }

          if (s.expiresAt) {
            const expMs = Date.parse(s.expiresAt);
            if (Number.isFinite(expMs) && expMs > now && expMs <= soonCutoff) {
              expiringSoon.push({ name: s.name, expiresAt: s.expiresAt });
            }
          }

          if (s.grants) {
            for (const g of s.grants) {
              const untilMs = Date.parse(g.until);
              if (Number.isFinite(untilMs) && untilMs > now) activeGrantsCount++;
            }
          }
        }

        const groups = [...groupCounts.values()].sort((a, b) => a.group.localeCompare(b.group));
        duplicateGroups.sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));
        expiringSoon.sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt) || a.name.localeCompare(b.name));

        const backup = latestBackup();
        const latestBackupAt = backup ? new Date(backup.at).toISOString() : null;
        const changedSinceBackup =
          status.secrets === 0
            ? 0
            : !backup
              ? status.secrets
              : status.changes.filter((at) => Date.parse(at) > backup.at).length;

        return text({
          version: VERSION,
          vaultVersion: status.vaultVersion,
          lockMode: status.lockMode,
          unlockedCached: isUnlockedCached(),
          needsInteractiveUnlock: needsInteractiveUnlock(),
          secretCount: status.secrets,
          v1Entries: status.v1Entries,
          v2Entries: status.v2Entries,
          unguardedCount: status.unguarded,
          unfingerprinted: status.unfingerprinted,
          groups,
          ungroupedCount,
          duplicateGroups,
          expiringSoon,
          activeGrantsCount,
          latestBackupAt,
          changedSinceBackup,
          staleCopiesCount: staleVaultCopies().length,
          cnsa2Ready: runtimePqcCapabilities().cnsa2Ready,
          defaultShell: defaultShell(),
          availableShells: availableShells(),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "list_grants",
    {
      title: "List active temporary grants",
      description:
        "Lists active non-expired temporary approval grants across secrets (sorted by soonest expiry first), optionally filtered by secret name, client substring, or working directory. Never returns secret values.",
      inputSchema: {
        name: z.string().optional().describe("Optional secret name to filter by (normalized to UPPER_SNAKE_CASE)."),
        client: z.string().optional().describe("Optional case-insensitive client substring filter, e.g. 'claude' or 'codex'."),
        cwd: z.string().optional().describe("Optional working directory filter (normalized before matching)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ name, client, cwd }) => {
      try {
        const nameFilter = name !== undefined ? normalizeName(name) : undefined;
        const clientFilter = client?.trim().toLowerCase() || undefined;
        let cwdFilter: string | undefined;
        if (cwd !== undefined) {
          const trimmedCwd = cwd.trim();
          if (requireCwd && trimmedCwd.length > 0 && !isStrictAbsolutePath(trimmedCwd)) {
            return text(`cwd must be an absolute path in HTTP mode (received "${trimmedCwd}").`, true);
          }
          if (requireCwd && trimmedCwd.length === 0) {
            return text("cwd must be a non-empty absolute path in HTTP mode.", true);
          }
          if (trimmedCwd.length > 0) {
            cwdFilter = normalizeScopeCwd(trimmedCwd);
          }
        }

        const secrets = await listSecrets();
        const now = Date.now();
        const grants: Array<{ name: string; client: string; cwd: string; until: string; remainingSeconds: number }> = [];

        for (const s of secrets) {
          if (nameFilter && s.name !== nameFilter) continue;
          if (!s.grants || s.grants.length === 0) continue;
          for (const g of s.grants) {
            const untilMs = Date.parse(g.until);
            if (!Number.isFinite(untilMs) || untilMs <= now) continue;
            if (clientFilter && !g.client.toLowerCase().includes(clientFilter)) continue;
            if (cwdFilter && g.cwd !== cwdFilter && normalizeScopeCwd(g.cwd) !== cwdFilter) continue;
            grants.push({
              name: s.name,
              client: g.client,
              cwd: g.cwd,
              until: g.until,
              remainingSeconds: Math.max(0, Math.ceil((untilMs - now) / 1000)),
            });
          }
        }

        grants.sort(
          (a, b) =>
            Date.parse(a.until) - Date.parse(b.until) ||
            a.name.localeCompare(b.name) ||
            a.client.localeCompare(b.client) ||
            a.cwd.localeCompare(b.cwd),
        );

        return text({ grants, total: grants.length });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "revoke_grant",
    {
      title: "Revoke temporary grants",
      description:
        "Revokes active temporary approval grants for one secret (optionally narrowed by client and/or cwd) or across all secrets (all: true). Strictly tightens security without a confirmation window and records an audit entry.",
      inputSchema: {
        name: z
          .string()
          .optional()
          .describe("Secret name whose temporary grants should be revoked (mutually exclusive with all: true). Normalized to UPPER_SNAKE_CASE."),
        all: z.boolean().optional().describe("Pass true to revoke all temporary grants across all secrets (mutually exclusive with name)."),
        client: z.string().optional().describe("Optional client scope filter when name is set."),
        cwd: z.string().optional().describe("Optional working directory scope filter when name is set."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name, all, client, cwd }, extra) => {
      try {
        const hasName = name !== undefined;
        const isAll = all === true;
        if (hasName && isAll) {
          return text("Provide either name or all: true, not both.", true);
        }
        if (!hasName && !isAll) {
          return text("Provide either name or all: true.", true);
        }
        if (isAll && (client !== undefined || cwd !== undefined)) {
          return text("client and cwd filters can only be used with name, not with all: true.", true);
        }

        const callerClient = await clientName();
        const signal = composeSignal(extra.signal, externalSignal);

        if (isAll) {
          const now = Date.now();
          const before = await listSecrets();
          const affectedNames: string[] = [];
          let activeGrantsBefore = 0;
          for (const s of before) {
            const active = (s.grants ?? []).filter((g) => Date.parse(g.until) > now);
            if (active.length > 0) {
              affectedNames.push(s.name);
              activeGrantsBefore += active.length;
            }
          }
          const affectedSecrets = await whileWaiting(
            extra,
            () => revokeAllTemporaryAccess(signal, revokeUnlockReason(callerClient)),
            () => "Waiting for unlock",
          );
          const revokedCount = affectedSecrets === 0 ? 0 : Math.max(activeGrantsBefore, affectedSecrets);
          if (revokedCount > 0) {
            record({
              event: "revoke",
              secrets: affectedNames,
              client: callerClient,
              detail: `all grants (${revokedCount} revoked across ${affectedSecrets} ${affectedSecrets === 1 ? "secret" : "secrets"})`,
            });
          }
          return text({ status: "revoked", revokedCount, all: true });
        }

        const normalized = normalizeName(name!);
        let cwdFilter: string | undefined;
        if (cwd !== undefined) {
          const trimmedCwd = cwd.trim();
          if (requireCwd && trimmedCwd.length > 0 && !isStrictAbsolutePath(trimmedCwd)) {
            return text(`cwd must be an absolute path in HTTP mode (received "${trimmedCwd}").`, true);
          }
          if (requireCwd && trimmedCwd.length === 0) {
            return text("cwd must be a non-empty absolute path in HTTP mode.", true);
          }
          if (trimmedCwd.length === 0) {
            return text("cwd filter must be non-empty when provided.", true);
          }
          cwdFilter = normalizeScopeCwd(trimmedCwd);
        }
        const clientRaw = client !== undefined ? client.trim() : undefined;
        const clientLower = clientRaw !== undefined ? clientRaw.toLowerCase() : undefined;
        const formattedClientLower = clientRaw ? formatClientName(clientRaw)?.toLowerCase() : undefined;

        const now = Date.now();
        const beforeMeta = await getMeta(normalized);
        const activeBefore = (beforeMeta?.grants ?? []).filter((g) => Date.parse(g.until) > now);

        let revokedCount = 0;
        let detail = "all grants";

        if (clientRaw === undefined && cwdFilter === undefined) {
          const revoked = await whileWaiting(
            extra,
            () => revokeTemporaryAccess(normalized, undefined, signal, revokeUnlockReason(callerClient, normalized)),
            () => "Waiting for unlock",
          );
          revokedCount = revoked ? Math.max(activeBefore.length, 1) : 0;
        } else {
          const matched = activeBefore.filter((g) => {
            if (clientLower !== undefined) {
              const gLower = g.client.toLowerCase();
              const exactOrFormatted = gLower === clientLower || (formattedClientLower !== undefined && gLower === formattedClientLower);
              if (!exactOrFormatted) return false;
            }
            if (cwdFilter !== undefined) {
              if (g.cwd !== cwdFilter && normalizeScopeCwd(g.cwd) !== cwdFilter) return false;
            }
            return true;
          });

          if (matched.length > 0) {
            revokedCount = await whileWaiting(
              extra,
              async () => {
                let count = 0;
                for (const g of matched) {
                  if (await revokeTemporaryAccess(normalized, { client: g.client, cwd: g.cwd }, signal, revokeUnlockReason(callerClient, normalized))) {
                    count++;
                  }
                }
                return count;
              },
              () => "Waiting for unlock",
            );
          } else if (clientRaw !== undefined && cwdFilter !== undefined) {
            const revoked = await whileWaiting(
              extra,
              () => revokeTemporaryAccess(normalized, { client: clientRaw, cwd: cwdFilter }, signal, revokeUnlockReason(callerClient, normalized)),
              () => "Waiting for unlock",
            );
            revokedCount = revoked ? 1 : 0;
          }

          if (clientRaw !== undefined && cwdFilter !== undefined) detail = `${formatClientName(clientRaw) ?? clientRaw} in ${cwdFilter}`;
          else if (clientRaw !== undefined) detail = `client=${formatClientName(clientRaw) ?? clientRaw}`;
          else detail = `cwd=${cwdFilter}`;
        }

        if (revokedCount > 0) {
          record({
            event: "revoke",
            secrets: [normalized],
            client: callerClient,
            detail,
          });
        }
        return text({ status: "revoked", revokedCount, name: normalized });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "lock_vault",
    {
      title: "Lock the vault",
      description:
        "Immediately wipes and zeroizes any in-memory cached master key so subsequent decrypting operations require unlocking again. Especially useful in shared HTTP server mode.",
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const hadCachedKey = hasCachedKey();
        relock();
        let lockMode: LockMode = "none";
        try {
          lockMode = vaultLockMode();
        } catch {
          // Credential store unavailable; report unlocked mode.
        }
        const client = await clientName();
        record({
          event: "lock",
          secrets: [],
          client,
          detail: hadCachedKey ? `relocked (${lockMode}, cleared cached key)` : `relocked (${lockMode}, no cached key)`,
        });
        return text({ status: "locked", lockMode, hadCachedKey });
      } catch (error) {
        return failure(error);
      }
    },
  );

  return server;
}

export async function startMcpServer(): Promise<void> {
  const parentPromise = parentProcessName();
  let server!: McpServer;
  server = createHushkeyMcpServer(async () => resolveClientName(server.server.getClientVersion()?.name, await parentPromise));
  // Windows this server opens show the pages it started with, whatever happens to the files later.
  pinAssets();
  await server.connect(new StdioServerTransport());
}
