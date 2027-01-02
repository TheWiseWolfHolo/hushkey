import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensurePrivateDir, writeFilePrivate } from "./fsx.js";
import { dataDir } from "./vault.js";

/** How a use was let through, or why it was not. */
export type Approval = "none" | "grant" | "once" | "15m" | "1h" | "always" | "declined" | "timeout" | "cancelled";

export interface Activity {
  at: string;
  event:
    | "run"
    | "denied"
    | "store"
    | "delete"
    | "rename"
    | "import"
    | "reveal"
    /** A setting changed without the value changing: confirm, purpose, group or lifetime. */
    | "update"
    /** A time-bounded approval was taken back in the manager. */
    | "revoke"
    /** Secrets left the vault as a backup file. */
    | "export"
    /** A secret passed its lifetime and was removed. */
    | "expire"
    | "lock"
    | "unlock"
    | "migrate";
  secrets: string[];
  client?: string | undefined;
  command?: string | undefined;
  /** What was piped to the command's standard input, redacted and cut to the same length as `command`. */
  stdin?: string | undefined;
  /** SHA-256 of the full standard input, so a truncated preview can still be matched to a script. */
  stdinSha256?: string | undefined;
  /** Free-form note on what changed, e.g. `confirm=false` or the backup file path. Never a value. */
  detail?: string | undefined;
  cwd?: string | undefined;
  shell?: string | undefined;
  approval?: Approval | undefined;
  exitCode?: number | null | undefined;
  timedOut?: boolean | undefined;
  aborted?: boolean | undefined;
  ms?: number | undefined;
}

const MAX_BYTES = 512 * 1024;
const MAX_COMMAND = 2000;

const logPath = () => join(dataDir(), "activity.jsonl");

/**
 * Appends one line to the activity log: which secrets were used, by whom, for what command and
 * how it ended. Names and commands only, never values. Logging must not break the action it
 * describes, so every failure here is swallowed.
 */
export function record(entry: Omit<Activity, "at">): void {
  try {
    ensurePrivateDir(dataDir());
    const path = logPath();
    const cut = (text: string | undefined) => (text && text.length > MAX_COMMAND ? `${text.slice(0, MAX_COMMAND)}…` : text);
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry, command: cut(entry.command), stdin: cut(entry.stdin) })}\n`;
    if (!existsSync(path)) {
      writeFilePrivate(path, line);
    } else {
      appendFileSync(path, line, { mode: 0o600 });
    }
    if (statSync(path).size > MAX_BYTES) {
      // Keep the newer half. Two processes trimming at once can drop a few lines, which is fine here.
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      writeFilePrivate(path, `${lines.slice(Math.floor(lines.length / 2)).join("\n")}\n`);
    }
  } catch {
    // The log is a convenience for the user, not a precondition.
  }
}

export type ActivityCategory = "all" | "run" | "denied" | "change" | "changes" | "reveal" | "security";

export interface ReadActivityOptions {
  limit?: number | undefined;
  offset?: number | undefined;
  name?: string | undefined;
  event?: Activity["event"] | undefined;
  category?: ActivityCategory | undefined;
  badOnly?: boolean | undefined;
  client?: string | undefined;
  query?: string | undefined;
}

const CHANGE_EVENTS = new Set<Activity["event"]>(["store", "delete", "rename", "import", "update", "revoke", "expire"]);
const SECURITY_EVENTS = new Set<Activity["event"]>(["export", "lock", "unlock", "migrate"]);

function matchesActivityCategory(entry: Activity, category: ActivityCategory | undefined): boolean {
  if (!category || category === "all") return true;
  if (category === "run") return entry.event === "run";
  if (category === "denied") return entry.event === "denied";
  if (category === "reveal") return entry.event === "reveal";
  if (category === "change" || category === "changes") return CHANGE_EVENTS.has(entry.event);
  if (category === "security") return SECURITY_EVENTS.has(entry.event);
  return true;
}

function isBadActivity(entry: Activity): boolean {
  return (
    entry.event === "denied" ||
    Boolean(entry.timedOut) ||
    Boolean(entry.aborted) ||
    (typeof entry.exitCode === "number" && entry.exitCode !== 0)
  );
}

function matchesActivityQuery(entry: Activity, q: string): boolean {
  return (
    entry.secrets.some((s) => typeof s === "string" && s.toLowerCase().includes(q)) ||
    Boolean(entry.client && entry.client.toLowerCase().includes(q)) ||
    Boolean(entry.command && entry.command.toLowerCase().includes(q)) ||
    Boolean(entry.stdin && entry.stdin.toLowerCase().includes(q)) ||
    Boolean(entry.detail && entry.detail.toLowerCase().includes(q)) ||
    Boolean(entry.cwd && entry.cwd.toLowerCase().includes(q))
  );
}

/**
 * Newest first. Filters (`name`, `event`, `category`, `badOnly`, `query`) are evaluated across the
 * full log before applying `offset` and `limit`.
 */
export function readActivity(options: ReadActivityOptions = {}): Activity[] {
  const limit = options.limit ?? 200;
  if (limit <= 0) return [];
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const q = options.query?.trim().toLowerCase() || "";
  const clientFilter = options.client?.trim().toLowerCase() || "";
  let text: string;
  try {
    text = readFileSync(logPath(), "utf8");
  } catch {
    return [];
  }
  const entries: Activity[] = [];
  const lines = text.split("\n");
  let skipped = 0;
  for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
    if (!lines[i]) continue;
    try {
      const entry = JSON.parse(lines[i]!) as Activity;
      if (typeof entry.at !== "string" || !Array.isArray(entry.secrets)) continue;
      if (options.name && !entry.secrets.includes(options.name)) continue;
      if (options.event && entry.event !== options.event) continue;
      if (!matchesActivityCategory(entry, options.category)) continue;
      if (options.badOnly && !isBadActivity(entry)) continue;
      if (clientFilter && (entry.client ?? "").trim().toLowerCase() !== clientFilter) continue;
      if (q && !matchesActivityQuery(entry, q)) continue;
      if (skipped < offset) {
        skipped++;
        continue;
      }
      entries.push(entry);
    } catch {
      // A line cut short by a crash; skip it.
    }
  }
  return entries;
}

/** Counts non-empty lines in the activity log without deserializing JSON entries. */
export function countActivity(): number {
  let buf: Buffer;
  try {
    buf = readFileSync(logPath());
  } catch {
    return 0;
  }
  let count = 0;
  let hasContent = false;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!;
    if (b === 10) {
      if (hasContent) count++;
      hasContent = false;
    } else if (b !== 13 && b !== 32 && b !== 9) {
      hasContent = true;
    }
  }
  if (hasContent) count++;
  return count;
}
