import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { retryTransient } from "./fsx.js";

// MCP clients name themselves loosely ("codex-mcp-client", "grok-shell-hushkey", "antigravity-client"),
// so match on the family rather than keeping a list of every spelling.
const FAMILIES: [RegExp, string][] = [
  [/^claude[-_ ]?code/, "Claude Code"],
  [/^claude/, "Claude"],
  [/^codex/, "Codex"],
  [/^gemini/, "Gemini CLI"],
  [/^antigravity/, "Antigravity"],
  [/^grok/, "Grok"],
  [/^devin/, "Devin"],
  [/^opencode/, "OpenCode"],
  [/^cursor/, "Cursor"],
  [/^windsurf/, "Windsurf"],
  [/^cline/, "Cline"],
  [/^zed/, "Zed"],
  [/^kiro/, "Kiro"],
  [/^qwen/, "Qwen Code"],
  [/^dsh/, "DeepSeek Harness"],
  [/^vibe|mistral[-_ ]?vibe/, "Mistral Vibe"],
];

/** The name shown to the user for an MCP client, from what it reported in the handshake. */
export function formatClientName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const key = raw.trim().toLowerCase();
  const family = FAMILIES.find(([pattern]) => pattern.test(key));
  if (family) return family[1];
  return raw.replace(/[-_]?mcp[-_]?client$/i, "").trim() || raw;
}

/** Names that say which SDK a client was built with, not which client it is. */
const GENERIC = /^(rmcp|mcp|mcp[-_]?client|client|unknown)?$/i;

/**
 * The image name of the process that started this one, e.g. `devin.exe`. Some clients report
 * only their SDK's default name in the handshake; the parent process still says who they are.
 */
export function parentProcessName(): Promise<string | undefined> {
  return new Promise((resolve) => {
    const [file, args] =
      process.platform === "win32"
        ? ["tasklist", ["/FI", `PID eq ${process.ppid}`, "/FO", "CSV", "/NH"]]
        : ["ps", ["-o", "comm=", "-p", String(process.ppid)]];
    execFile(file, args, { windowsHide: true, timeout: 5000 }, (error, stdout) => {
      const name = error ? "" : process.platform === "win32" ? (/^"([^"]+)"/.exec(stdout.trim())?.[1] ?? "") : stdout.trim().split("/").pop()!;
      resolve(name || undefined);
    });
  });
}

/** Prefers what the client reported; falls back to a recognised parent process when that is generic. */
export function resolveClientName(reported: string | undefined, parent: string | undefined): string | undefined {
  if (!GENERIC.test(reported?.trim() ?? "")) return formatClientName(reported);
  const key = (parent ?? "").toLowerCase();
  return FAMILIES.find(([pattern]) => pattern.test(key))?.[1] ?? formatClientName(reported);
}

export type ClientConfigFormat = "json-mcpServers" | "json-opencode" | "json-zed" | "toml-mcpServers";

export interface ClientCandidate {
  client: string;
  path: string;
  format: ClientConfigFormat;
}

export interface ClientConfig {
  client: string;
  path: string;
  format: ClientConfigFormat;
  /** `here` points at this install, `elsewhere` at another copy, `absent` has no hushkey entry. */
  state: "here" | "elsewhere" | "absent";
  /** True when the client connects via local Streamable HTTP (direct or local HTTP MCP proxy) rather than STDIO. */
  isHttp: boolean;
  /** Transport mode when registered; omitted when `state === "absent"`. */
  transport?: "http" | "stdio" | undefined;
  /** The server is started with `--disable-sigusr1`, so another program cannot switch on its debugger and read its memory. */
  hardened: boolean;
}

/**
 * Node lets any program of the same user turn on the debugger of a running node process
 * (`process._debugProcess(pid)`), and with it read whatever the process holds, an unlocked master
 * key included. This flag takes that entry point away.
 */
export const HARDEN_FLAG = "--disable-sigusr1";

export interface ClientScanOptions {
  homeDir?: string | undefined;
  appDataDir?: string | undefined;
  candidates?: ClientCandidate[] | undefined;
}

export interface SetupClientsOptions extends ClientScanOptions {
  client?: string | undefined;
  all?: boolean | undefined;
  dryRun?: boolean | undefined;
  repair?: boolean | undefined;
}

export interface SetupClientResult {
  client: string;
  path: string;
  format: ClientConfigFormat;
  before: "here" | "elsewhere" | "absent";
  action: "registered" | "repaired" | "unchanged" | "skipped" | "error";
  backupPath?: string | undefined;
  detail?: string | undefined;
}

export interface SetupClientsSummary {
  dryRun: boolean;
  results: SetupClientResult[];
}

function normalizePath(p: string): string {
  return p.replace(/\\+/g, "/").replace(/\/+/g, "/");
}

function normalizeForCompare(p: string): string {
  return normalizePath(p).toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strips `//` and `/* ... *\/` comments and trailing commas outside string literals so JSONC configs parse cleanly. */
function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  // Remove trailing commas before closing `}` or `]` outside strings.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]!;
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k]!)) k++;
      if (out[k] === "}" || out[k] === "]") continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

function parseJsonConfig(text: string): Record<string, unknown> | undefined {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(trimmed));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function classifyCommand(command: string | undefined, args: string[], cliPath: string): "here" | "elsewhere" | "absent" {
  if (!command || !command.trim()) return "absent";
  const wanted = normalizeForCompare(cliPath);
  const cmdNorm = normalizeForCompare(command.trim());
  const cmdBase = cmdNorm.split("/").pop() ?? "";
  const argsNorm = args.map((a) => normalizeForCompare(a.trim()));

  if ((cmdBase === "cmd" || cmdBase === "cmd.exe") && argsNorm[0] === "/c" && args.length >= 2) {
    return classifyCommand(args[1], args.slice(2), cliPath);
  }

  if (cmdBase === "node" || cmdBase === "node.exe") {
    const hasMcp = argsNorm.includes("mcp");
    if (hasMcp && argsNorm.some((a) => a === wanted)) return "here";
    return "elsewhere";
  }

  if (/^hushkey(?:\.(?:cmd|exe|ps1))?$/.test(cmdBase)) {
    if (!argsNorm.includes("mcp")) return "elsewhere";
    // Bare `hushkey` shim on PATH resolves to the active install.
    if (cmdNorm === cmdBase) return "here";
    const cmdDir = cmdNorm.slice(0, cmdNorm.lastIndexOf("/"));
    if (cmdDir && wanted.startsWith(`${cmdDir}/`)) return "here";
    return "elsewhere";
  }

  return "elsewhere";
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

type ConfigInspection = {
  state: "here" | "elsewhere" | "absent";
  isHttp: boolean;
  hardened: boolean;
};

function hasHardenFlag(command: string | undefined, args: string[]): boolean {
  if (args.some((arg) => arg.trim() === HARDEN_FLAG)) return true;
  if (command && command.trim().split(/\s+/).includes(HARDEN_FLAG)) return true;
  return false;
}

/**
 * Recognizes local hushkey HTTP endpoints: both direct `hushkey serve-http` (`http://127.0.0.1:18488/mcp`, `/`)
 * and local HTTP MCP proxy paths (e.g. `http://127.0.0.1:37373/mcp/hushkey` or `http://localhost:37373/hushkey`).
 */
function isLocalHushkeyHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") return false;
  const path = parsed.pathname.toLowerCase().replace(/\/+$/, "") || "/";
  return path === "/" || path === "/mcp" || /(?:^|\/)hushkey(?:\/|$)/.test(path);
}

function extractEntryHttpUrl(entry: Record<string, unknown>): string | undefined {
  for (const key of ["url", "serverUrl", "httpUrl", "server_url", "http_url"] as const) {
    const value = entry[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function inspectJsonMcpServers(root: Record<string, unknown>, cliPath: string): ConfigInspection {
  const servers = root.mcpServers;
  if (!isRecord(servers)) return { state: "absent", isHttp: false, hardened: false };
  const entry = servers.hushkey;
  if (!isRecord(entry)) return { state: "absent", isHttp: false, hardened: false };
  if (entry.disabled === true || entry.enabled === false) return { state: "absent", isHttp: false, hardened: false };
  const url = extractEntryHttpUrl(entry);
  if (url && isLocalHushkeyHttpUrl(url)) return { state: "here", isHttp: true, hardened: true };
  const command = typeof entry.command === "string" ? entry.command : undefined;
  const args = stringArray(entry.args);
  if (command && command.trim()) {
    return { state: classifyCommand(command, args, cliPath), isHttp: false, hardened: hasHardenFlag(command, args) };
  }
  if (url) return { state: "elsewhere", isHttp: false, hardened: false };
  return { state: "absent", isHttp: false, hardened: false };
}

function inspectJsonOpenCode(root: Record<string, unknown>, cliPath: string): ConfigInspection {
  const mcp = root.mcp;
  if (!isRecord(mcp)) return { state: "absent", isHttp: false, hardened: false };
  const entry = mcp.hushkey;
  if (!isRecord(entry)) return { state: "absent", isHttp: false, hardened: false };
  if (entry.enabled === false || entry.disabled === true) return { state: "absent", isHttp: false, hardened: false };
  const url = extractEntryHttpUrl(entry);
  if (url && isLocalHushkeyHttpUrl(url)) return { state: "here", isHttp: true, hardened: true };
  if (Array.isArray(entry.command)) {
    const parts = stringArray(entry.command);
    if (parts.length > 0) {
      return {
        state: classifyCommand(parts[0], parts.slice(1), cliPath),
        isHttp: false,
        hardened: hasHardenFlag(parts[0], parts.slice(1)),
      };
    }
  }
  if (typeof entry.command === "string" && entry.command.trim()) {
    const args = stringArray(entry.args);
    return {
      state: classifyCommand(entry.command, args, cliPath),
      isHttp: false,
      hardened: hasHardenFlag(entry.command, args),
    };
  }
  if (url) return { state: "elsewhere", isHttp: false, hardened: false };
  return { state: "absent", isHttp: false, hardened: false };
}

function inspectJsonZed(root: Record<string, unknown>, cliPath: string): ConfigInspection {
  const servers = root.context_servers;
  if (!isRecord(servers)) return { state: "absent", isHttp: false, hardened: false };
  const entry = servers.hushkey;
  if (!isRecord(entry)) return { state: "absent", isHttp: false, hardened: false };
  if (entry.enabled === false || entry.disabled === true) return { state: "absent", isHttp: false, hardened: false };
  const url = extractEntryHttpUrl(entry);
  if (url && isLocalHushkeyHttpUrl(url)) return { state: "here", isHttp: true, hardened: true };
  if (isRecord(entry.command)) {
    const cmdPath = typeof entry.command.path === "string" ? entry.command.path : undefined;
    const args = stringArray(entry.command.args);
    return { state: classifyCommand(cmdPath, args, cliPath), isHttp: false, hardened: hasHardenFlag(cmdPath, args) };
  }
  if (typeof entry.command === "string" && entry.command.trim()) {
    const args = stringArray(entry.args);
    return {
      state: classifyCommand(entry.command, args, cliPath),
      isHttp: false,
      hardened: hasHardenFlag(entry.command, args),
    };
  }
  if (url) return { state: "elsewhere", isHttp: false, hardened: false };
  return { state: "absent", isHttp: false, hardened: false };
}

/** Strips TOML `#` comments outside quoted strings on a single line. */
function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteTomlString(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return undefined;
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    let out = "";
    for (let i = 1; i < trimmed.length - 1; i++) {
      const ch = trimmed[i]!;
      if (ch === "\\" && i + 1 < trimmed.length - 1) {
        const next = trimmed[++i]!;
        if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "t") out += "\t";
        else if (next === '"') out += '"';
        else if (next === "\\") out += "\\";
        else out += next;
      } else {
        out += ch;
      }
    }
    return out;
  }
  return undefined;
}

function parseTomlStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1);
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i]!)) i++;
    if (i >= inner.length) break;
    const quote = inner[i];
    if (quote !== '"' && quote !== "'") {
      while (i < inner.length && inner[i] !== ",") i++;
      continue;
    }
    let j = i + 1;
    let escaped = false;
    while (j < inner.length) {
      const ch = inner[j]!;
      if (quote === '"' && escaped) {
        escaped = false;
      } else if (quote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        j++;
        break;
      }
      j++;
    }
    const parsed = unquoteTomlString(inner.slice(i, j));
    if (parsed !== undefined) items.push(parsed);
    i = j;
  }
  return items;
}

function tomlHeaderParts(headerLine: string): string[] | undefined {
  const trimmed = stripTomlComment(headerLine).trim();
  const match = /^\[\[?\s*(.+?)\s*\]?\]$/.exec(trimmed);
  if (!match) return undefined;
  return match[1]!.split(".").map((segment) => {
    const s = segment.trim();
    return (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) ? s.slice(1, -1) : s;
  });
}

function isHushkeyTomlHeader(headerLine: string): boolean {
  const parts = tomlHeaderParts(headerLine);
  return Boolean(parts && parts.length === 2 && parts[0] === "mcp_servers" && parts[1] === "hushkey");
}

function isHushkeySubtableTomlHeader(headerLine: string): boolean {
  const parts = tomlHeaderParts(headerLine);
  return Boolean(parts && parts.length > 2 && parts[0] === "mcp_servers" && parts[1] === "hushkey");
}

function isAnyTomlHeader(line: string): boolean {
  const trimmed = stripTomlComment(line).trim();
  return /^\[.+\]$/.test(trimmed);
}

function bracketBalance(fragment: string): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < fragment.length; i++) {
    const ch = fragment[i]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
    }
  }
  return depth;
}

function inspectTomlMcpServers(text: string, cliPath: string): ConfigInspection {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  let inHushkey = false;
  let foundSection = false;
  let command: string | undefined;
  let args: string[] = [];
  let url: string | undefined;
  let disabled = false;

  for (let i = 0; i < lines.length; i++) {
    const clean = stripTomlComment(lines[i]!).trim();
    if (!clean) continue;
    if (isAnyTomlHeader(clean)) {
      inHushkey = isHushkeyTomlHeader(clean);
      if (inHushkey) {
        foundSection = true;
        command = undefined;
        args = [];
        url = undefined;
        disabled = false;
      }
      continue;
    }
    if (!inHushkey) continue;
    const eq = clean.indexOf("=");
    if (eq === -1) continue;
    const key = clean.slice(0, eq).trim().replace(/^["']|["']$/g, "");
    let value = clean.slice(eq + 1).trim();
    if (key === "args" && value.startsWith("[")) {
      let depth = bracketBalance(value);
      while (depth > 0 && i + 1 < lines.length) {
        i++;
        const nextLine = stripTomlComment(lines[i]!).trim();
        value += ` ${nextLine}`;
        depth += bracketBalance(nextLine);
      }
      args = parseTomlStringArray(value);
    } else if (key === "command") {
      command = unquoteTomlString(value);
    } else if (key === "url" || key === "serverUrl" || key === "httpUrl" || key === "server_url" || key === "http_url") {
      url = unquoteTomlString(value);
    } else if (key === "enabled" && value === "false") {
      disabled = true;
    } else if (key === "disabled" && value === "true") {
      disabled = true;
    }
  }

  if (!foundSection || disabled) return { state: "absent", isHttp: false, hardened: false };
  if (url && isLocalHushkeyHttpUrl(url)) return { state: "here", isHttp: true, hardened: true };
  if (command && command.trim()) {
    return { state: classifyCommand(command, args, cliPath), isHttp: false, hardened: hasHardenFlag(command, args) };
  }
  if (url) return { state: "elsewhere", isHttp: false, hardened: false };
  return { state: "absent", isHttp: false, hardened: false };
}

function inspectClientConfigDetails(format: ClientConfigFormat, text: string, cliPath: string): ConfigInspection {
  if (format === "toml-mcpServers") return inspectTomlMcpServers(text, cliPath);
  const parsed = parseJsonConfig(text);
  if (!parsed) return { state: "absent", isHttp: false, hardened: false };
  if (format === "json-opencode") return inspectJsonOpenCode(parsed, cliPath);
  if (format === "json-zed") return inspectJsonZed(parsed, cliPath);
  return inspectJsonMcpServers(parsed, cliPath);
}

/** Evaluates a single config file's contents structurally without false positives on comments or disabled entries. */
export function inspectClientConfigText(format: ClientConfigFormat, text: string, cliPath: string): "here" | "elsewhere" | "absent" {
  return inspectClientConfigDetails(format, text, cliPath).state;
}

export function defaultClientCandidates(options?: { homeDir?: string | undefined; appDataDir?: string | undefined }): ClientCandidate[] {
  const home = options?.homeDir ?? homedir();
  const appData =
    options?.appDataDir ??
    (process.platform === "win32"
      ? (process.env.APPDATA ?? join(home, "AppData", "Roaming"))
      : process.platform === "darwin"
        ? join(home, "Library", "Application Support")
        : join(home, ".config"));
  const devinDir = process.platform === "win32" ? join(appData, "devin") : join(home, ".config", "devin");
  const claudeDesktopPath = join(appData, "Claude", "claude_desktop_config.json");
  const clinePath = join(appData, "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json");
  const zedPath = process.platform === "win32" ? join(appData, "Zed", "settings.json") : join(home, ".config", "zed", "settings.json");

  return [
    { client: "Claude Code", path: join(home, ".claude.json"), format: "json-mcpServers" },
    { client: "Claude Desktop", path: claudeDesktopPath, format: "json-mcpServers" },
    { client: "Codex", path: join(home, ".codex", "config.toml"), format: "toml-mcpServers" },
    { client: "Gemini CLI", path: join(home, ".gemini", "settings.json"), format: "json-mcpServers" },
    { client: "Antigravity", path: join(home, ".gemini", "config", "mcp_config.json"), format: "json-mcpServers" },
    { client: "Antigravity CLI", path: join(home, ".gemini", "antigravity-cli", "mcp_config.json"), format: "json-mcpServers" },
    { client: "Grok", path: join(home, ".grok", "config.toml"), format: "toml-mcpServers" },
    { client: "Devin", path: join(devinDir, "mcp_config.json"), format: "json-mcpServers" },
    { client: "Cursor", path: join(home, ".cursor", "mcp.json"), format: "json-mcpServers" },
    { client: "Windsurf", path: join(home, ".codeium", "windsurf", "mcp_config.json"), format: "json-mcpServers" },
    { client: "OpenCode", path: join(home, ".config", "opencode", "opencode.json"), format: "json-opencode" },
    { client: "OpenCode", path: join(home, ".config", "opencode", "opencode.jsonc"), format: "json-opencode" },
    { client: "Kiro", path: join(home, ".kiro", "settings", "mcp.json"), format: "json-mcpServers" },
    { client: "Cline", path: clinePath, format: "json-mcpServers" },
    { client: "Zed", path: zedPath, format: "json-zed" },
    { client: "Qwen Code", path: join(home, ".qwen", "settings.json"), format: "json-mcpServers" },
  ];
}

/** Looks through the config files of the agents installed on this machine for a hushkey entry. */
export function findClientConfigs(cliPath: string, options?: ClientScanOptions): ClientConfig[] {
  const candidates = options?.candidates ?? defaultClientCandidates(options);
  const found: ClientConfig[] = [];
  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) continue;
    let text: string;
    try {
      text = readFileSync(candidate.path, "utf8");
    } catch {
      continue;
    }
    const details = inspectClientConfigDetails(candidate.format, text, cliPath);
    found.push({
      client: candidate.client,
      path: candidate.path,
      format: candidate.format,
      state: details.state,
      isHttp: details.isHttp,
      ...(details.state !== "absent" ? { transport: details.isHttp ? ("http" as const) : ("stdio" as const) } : {}),
      hardened: details.hardened,
    });
  }
  return found;
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** String-aware check for `//` or `/* ... *\/` comments outside JSON string literals. */
function hasJsonComments(input: string): boolean {
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "/" && (input[i + 1] === "/" || input[i + 1] === "*")) {
      return true;
    }
  }
  return false;
}

interface JsoncToken {
  kind: "{" | "}" | "[" | "]" | ":" | "," | "string" | "literal";
  start: number;
  end: number;
  stringValue?: string;
}

interface JsoncPropertySpan {
  key: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
  commaEnd?: number | undefined;
  objectSpan?: JsoncObjectSpan | undefined;
}

interface JsoncObjectSpan {
  start: number;
  end: number;
  closeBraceStart: number;
  properties: JsoncPropertySpan[];
}

function tokenizeJsonc(input: string): JsoncToken[] | undefined {
  const tokens: JsoncToken[] = [];
  let i = input.startsWith("\uFEFF") ? 1 : 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && input[i + 1] === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n" && input[i] !== "\r") i++;
      continue;
    }
    if (ch === "/" && input[i + 1] === "*") {
      const close = input.indexOf("*/", i + 2);
      if (close === -1) return undefined;
      i = close + 2;
      continue;
    }
    if (ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === ":" || ch === ",") {
      tokens.push({ kind: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      let escaped = false;
      while (i < input.length) {
        const c = input[i]!;
        if (escaped) {
          escaped = false;
          i++;
          continue;
        }
        if (c === "\\") {
          escaped = true;
          i++;
          continue;
        }
        if (c === '"') {
          i++;
          break;
        }
        i++;
      }
      const rawLiteral = input.slice(start, i);
      let stringValue: string;
      try {
        stringValue = JSON.parse(rawLiteral) as string;
      } catch {
        return undefined;
      }
      tokens.push({ kind: "string", start, end: i, stringValue });
      continue;
    }
    const start = i;
    while (i < input.length && !/[\s{}\[\]:,"]/.test(input[i]!) && !(input[i] === "/" && (input[i + 1] === "/" || input[i + 1] === "*"))) {
      i++;
    }
    if (i === start) return undefined;
    tokens.push({ kind: "literal", start, end: i });
  }
  return tokens;
}

function parseJsoncValueSpan(
  tokens: JsoncToken[],
  idx: number,
): { nextIdx: number; start: number; end: number; objectSpan?: JsoncObjectSpan | undefined } | undefined {
  const tok = tokens[idx];
  if (!tok) return undefined;
  if (tok.kind === "string" || tok.kind === "literal") {
    return { nextIdx: idx + 1, start: tok.start, end: tok.end };
  }
  if (tok.kind === "[") {
    let cur = idx + 1;
    while (cur < tokens.length) {
      if (tokens[cur]!.kind === "]") {
        return { nextIdx: cur + 1, start: tok.start, end: tokens[cur]!.end };
      }
      const elem = parseJsoncValueSpan(tokens, cur);
      if (!elem) return undefined;
      cur = elem.nextIdx;
      if (tokens[cur]?.kind === ",") cur++;
    }
    return undefined;
  }
  if (tok.kind === "{") {
    const properties: JsoncPropertySpan[] = [];
    let cur = idx + 1;
    while (cur < tokens.length) {
      const current = tokens[cur]!;
      if (current.kind === "}") {
        const objectSpan: JsoncObjectSpan = {
          start: tok.start,
          end: current.end,
          closeBraceStart: current.start,
          properties,
        };
        return { nextIdx: cur + 1, start: tok.start, end: current.end, objectSpan };
      }
      if (current.kind !== "string" || current.stringValue === undefined) return undefined;
      if (tokens[cur + 1]?.kind !== ":") return undefined;
      const val = parseJsoncValueSpan(tokens, cur + 2);
      if (!val) return undefined;
      cur = val.nextIdx;
      let commaEnd: number | undefined;
      if (tokens[cur]?.kind === ",") {
        commaEnd = tokens[cur]!.end;
        cur++;
      }
      properties.push({
        key: current.stringValue,
        keyStart: current.start,
        valueStart: val.start,
        valueEnd: val.end,
        ...(commaEnd !== undefined ? { commaEnd } : {}),
        ...(val.objectSpan ? { objectSpan: val.objectSpan } : {}),
      });
    }
    return undefined;
  }
  return undefined;
}

function lineIndentAt(text: string, pos: number): string {
  const lineStart = text.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
  const prefix = text.slice(lineStart, pos);
  const match = /^[ \t]*/.exec(prefix);
  return match ? match[0] : "";
}

function detectJsonIndentUnit(text: string, rootSpan: JsoncObjectSpan): string {
  if (rootSpan.properties.length > 0) {
    const firstIndent = lineIndentAt(text, rootSpan.properties[0]!.keyStart);
    if (firstIndent.length > 0) return firstIndent;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^([ \t]+)\S/.exec(line);
    if (m && m[1] && !line.trimStart().startsWith("*")) return m[1];
  }
  return "  ";
}

function formatJsonBlock(value: unknown, indentUnit: string, baseIndent: string, eol: string): string {
  const raw = JSON.stringify(value, null, indentUnit);
  const lines = raw.split("\n");
  return lines.map((line, idx) => (idx === 0 ? line : `${baseIndent}${line}`)).join(eol);
}

/** Advances past horizontal whitespace and any same-line trailing comment (`//...` or single-line `/*...*\/`). */
function endOfSameLine(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\r" && text[i] !== "\n") i++;
      break;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const nl = text.indexOf("\n", i + 2);
      if (close !== -1 && (nl === -1 || close < nl)) {
        i = close + 2;
        continue;
      }
      break;
    }
    break;
  }
  return i;
}

function buildHushkeyJsonEntry(format: Exclude<ClientConfigFormat, "toml-mcpServers">, normalizedCli: string): {
  containerKey: "mcp" | "context_servers" | "mcpServers";
  entryValue: Record<string, unknown>;
} {
  if (format === "json-opencode") {
    return {
      containerKey: "mcp",
      entryValue: {
        type: "local",
        command: ["node", HARDEN_FLAG, normalizedCli, "mcp"],
        enabled: true,
      },
    };
  }
  if (format === "json-zed") {
    return {
      containerKey: "context_servers",
      entryValue: {
        command: {
          path: "node",
          args: [HARDEN_FLAG, normalizedCli, "mcp"],
        },
      },
    };
  }
  return {
    containerKey: "mcpServers",
    entryValue: {
      command: "node",
      args: [HARDEN_FLAG, normalizedCli, "mcp"],
    },
  };
}

function editJsoncPreservingComments(
  format: Exclude<ClientConfigFormat, "toml-mcpServers">,
  existingText: string,
  cliPath: string,
): string | undefined {
  const tokens = tokenizeJsonc(existingText);
  if (!tokens || tokens.length === 0 || tokens[0]!.kind !== "{") return undefined;
  const parsedRoot = parseJsoncValueSpan(tokens, 0);
  if (!parsedRoot || parsedRoot.nextIdx !== tokens.length || !parsedRoot.objectSpan) return undefined;

  const rootSpan = parsedRoot.objectSpan;
  const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
  const indentUnit = detectJsonIndentUnit(existingText, rootSpan);
  const rootCloseIndent = lineIndentAt(existingText, rootSpan.closeBraceStart);
  const normalizedCli = normalizePath(cliPath);
  const { containerKey, entryValue } = buildHushkeyJsonEntry(format, normalizedCli);

  const containerProp = rootSpan.properties.find((p) => p.key === containerKey);
  let candidate: string;

  if (containerProp && containerProp.objectSpan) {
    const containerObj = containerProp.objectSpan;
    const existingEntry = containerObj.properties.find((p) => p.key === "hushkey");
    if (existingEntry) {
      const entryIndent = lineIndentAt(existingText, existingEntry.keyStart) || `${rootCloseIndent}${indentUnit}${indentUnit}`;
      const formatted = formatJsonBlock(entryValue, indentUnit, entryIndent, eol);
      candidate = `${existingText.slice(0, existingEntry.valueStart)}${formatted}${existingText.slice(existingEntry.valueEnd)}`;
    } else if (containerObj.properties.length === 0) {
      const containerIndent = lineIndentAt(existingText, containerProp.keyStart) || `${rootCloseIndent}${indentUnit}`;
      const entryIndent = `${containerIndent}${indentUnit}`;
      const formatted = formatJsonBlock(entryValue, indentUnit, entryIndent, eol);
      const innerRaw = existingText.slice(containerObj.start + 1, containerObj.closeBraceStart);
      const innerHasNewline = innerRaw.includes("\n");
      const prefix = innerHasNewline ? `${entryIndent}"hushkey": ${formatted}${eol}${containerIndent}` : `${eol}${entryIndent}"hushkey": ${formatted}${eol}${containerIndent}`;
      candidate = `${existingText.slice(0, containerObj.closeBraceStart)}${prefix}${existingText.slice(containerObj.closeBraceStart)}`;
    } else {
      const lastProp = containerObj.properties[containerObj.properties.length - 1]!;
      const entryIndent = lineIndentAt(existingText, lastProp.keyStart) || `${rootCloseIndent}${indentUnit}${indentUnit}`;
      const formatted = formatJsonBlock(entryValue, indentUnit, entryIndent, eol);
      const hadTrailingComma = lastProp.commaEnd !== undefined;
      const propText = `${eol}${entryIndent}"hushkey": ${formatted}${hadTrailingComma ? "," : ""}`;
      if (hadTrailingComma) {
        const insertAt = endOfSameLine(existingText, lastProp.commaEnd!);
        candidate = `${existingText.slice(0, insertAt)}${propText}${existingText.slice(insertAt)}`;
      } else {
        const afterSameLine = endOfSameLine(existingText, lastProp.valueEnd);
        candidate = `${existingText.slice(0, lastProp.valueEnd)},${existingText.slice(lastProp.valueEnd, afterSameLine)}${propText}${existingText.slice(afterSameLine)}`;
      }
    }
  } else if (containerProp) {
    // Container key exists with a non-object value (e.g. null); replace its value span in-place.
    const containerIndent = lineIndentAt(existingText, containerProp.keyStart) || `${rootCloseIndent}${indentUnit}`;
    const formatted = formatJsonBlock({ hushkey: entryValue }, indentUnit, containerIndent, eol);
    candidate = `${existingText.slice(0, containerProp.valueStart)}${formatted}${existingText.slice(containerProp.valueEnd)}`;
  } else if (rootSpan.properties.length === 0) {
    const topIndent = `${rootCloseIndent}${indentUnit}`;
    const formatted = formatJsonBlock({ hushkey: entryValue }, indentUnit, topIndent, eol);
    const innerRaw = existingText.slice(rootSpan.start + 1, rootSpan.closeBraceStart);
    const innerHasNewline = innerRaw.includes("\n");
    const insertion = innerHasNewline
      ? `${topIndent}${JSON.stringify(containerKey)}: ${formatted}${eol}${rootCloseIndent}`
      : `${eol}${topIndent}${JSON.stringify(containerKey)}: ${formatted}${eol}${rootCloseIndent}`;
    candidate = `${existingText.slice(0, rootSpan.closeBraceStart)}${insertion}${existingText.slice(rootSpan.closeBraceStart)}`;
  } else {
    const lastRootProp = rootSpan.properties[rootSpan.properties.length - 1]!;
    const topIndent = lineIndentAt(existingText, lastRootProp.keyStart) || `${rootCloseIndent}${indentUnit}`;
    const formatted = formatJsonBlock({ hushkey: entryValue }, indentUnit, topIndent, eol);
    const hadTrailingComma = lastRootProp.commaEnd !== undefined;
    const propText = `${eol}${topIndent}${JSON.stringify(containerKey)}: ${formatted}${hadTrailingComma ? "," : ""}`;
    if (hadTrailingComma) {
      const insertAt = endOfSameLine(existingText, lastRootProp.commaEnd!);
      candidate = `${existingText.slice(0, insertAt)}${propText}${existingText.slice(insertAt)}`;
    } else {
      const afterSameLine = endOfSameLine(existingText, lastRootProp.valueEnd);
      candidate = `${existingText.slice(0, lastRootProp.valueEnd)},${existingText.slice(lastRootProp.valueEnd, afterSameLine)}${propText}${existingText.slice(afterSameLine)}`;
    }
  }

  const verified = inspectClientConfigDetails(format, candidate, cliPath);
  if (verified.state !== "here" || !verified.hardened || !parseJsonConfig(candidate)) {
    return undefined;
  }
  return candidate;
}

function buildUpdatedConfig(format: ClientConfigFormat, existingText: string | undefined, cliPath: string): string {
  const normalizedCli = normalizePath(cliPath);
  if (format === "toml-mcpServers") {
    const eol = existingText?.includes("\r\n") ? "\r\n" : "\n";
    const blockLines = [
      "[mcp_servers.hushkey]",
      'command = "node"',
      `args = ["${HARDEN_FLAG}", "${escapeTomlString(normalizedCli)}", "mcp"]`,
      "tool_timeout_sec = 600",
    ];
    if (!existingText || !existingText.trim()) {
      return `${blockLines.join(eol)}${eol}`;
    }
    const lines = existingText.replace(/^\uFEFF/, "").split(/\r?\n/);
    let startIdx = -1;
    let endIdx = lines.length;
    for (let i = 0; i < lines.length; i++) {
      if (isHushkeyTomlHeader(lines[i]!)) {
        startIdx = i;
        for (let j = i + 1; j < lines.length; j++) {
          if (isAnyTomlHeader(lines[j]!) && !isHushkeySubtableTomlHeader(lines[j]!)) {
            endIdx = j;
            break;
          }
        }
        break;
      }
    }
    if (startIdx !== -1) {
      // Preserve a blank line before the following section if one existed.
      let trailingBlanks = 0;
      while (endIdx - trailingBlanks - 1 > startIdx && lines[endIdx - trailingBlanks - 1]!.trim() === "") {
        trailingBlanks++;
      }
      // Also drop any non-adjacent `[mcp_servers.hushkey.*]` subtables left elsewhere in the file.
      const stripOrphanSubtables = (segment: string[]): string[] => {
        const out: string[] = [];
        let skipping = false;
        for (const line of segment) {
          if (isAnyTomlHeader(line)) {
            skipping = isHushkeySubtableTomlHeader(line);
          }
          if (!skipping) out.push(line);
        }
        return out;
      };
      const nextLines = [
        ...stripOrphanSubtables(lines.slice(0, startIdx)),
        ...blockLines,
        ...Array(trailingBlanks).fill(""),
        ...stripOrphanSubtables(lines.slice(endIdx)),
      ];
      const joined = nextLines.join(eol);
      return joined.endsWith(eol) ? joined : `${joined}${eol}`;
    }
    const trimmedEnd = existingText.replace(/^\uFEFF/, "").replace(/(?:\r?\n)+$/, "");
    return `${trimmedEnd}${eol}${eol}${blockLines.join(eol)}${eol}`;
  }

  let root: Record<string, unknown>;
  if (existingText && existingText.trim()) {
    const parsed = parseJsonConfig(existingText);
    if (!parsed) throw new Error("Existing JSON config could not be parsed.");
    if (hasJsonComments(existingText)) {
      const preserved = editJsoncPreservingComments(format, existingText, cliPath);
      if (preserved !== undefined) return preserved;
    }
    root = parsed;
  } else {
    root = {};
  }

  if (format === "json-opencode") {
    const mcp = isRecord(root.mcp) ? { ...root.mcp } : {};
    mcp.hushkey = {
      type: "local",
      command: ["node", HARDEN_FLAG, normalizedCli, "mcp"],
      enabled: true,
    };
    root.mcp = mcp;
  } else if (format === "json-zed") {
    const servers = isRecord(root.context_servers) ? { ...root.context_servers } : {};
    servers.hushkey = {
      command: {
        path: "node",
        args: [HARDEN_FLAG, normalizedCli, "mcp"],
      },
    };
    root.context_servers = servers;
  } else {
    const servers = isRecord(root.mcpServers) ? { ...root.mcpServers } : {};
    servers.hushkey = {
      command: "node",
      args: [HARDEN_FLAG, normalizedCli, "mcp"],
    };
    root.mcpServers = servers;
  }

  return `${JSON.stringify(root, null, 2)}\n`;
}

function writeFileAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    retryTransient(() => renameSync(tmpPath, filePath));
  } catch {
    try {
      retryTransient(() => writeFileSync(filePath, content, "utf8"));
    } finally {
      rmSync(tmpPath, { force: true });
    }
  } finally {
    if (existsSync(tmpPath)) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {}
    }
  }
}

function matchClientName(candidate: string, query: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  return norm(candidate) === norm(query);
}

/**
 * Registers hushkey MCP in installed agent configs and optionally repairs `"elsewhere"` drifted configs.
 * Creates `<path>.bak` before modifying any existing file and preserves all unrelated keys and sections.
 */
export function setupClients(cliPath: string, options?: SetupClientsOptions): SetupClientsSummary {
  const candidates = options?.candidates ?? defaultClientCandidates(options);
  const dryRun = Boolean(options?.dryRun);
  const repair = Boolean(options?.repair);
  const all = Boolean(options?.all);

  let targets: ClientCandidate[];
  if (options?.client) {
    const matched = candidates.filter((c) => matchClientName(c.client, options.client!));
    if (matched.length === 0) {
      const supported = [...new Set(candidates.map((c) => c.client))].join(", ");
      throw new Error(`Unknown client "${options.client}". Supported: ${supported}`);
    }
    if (matched.length > 1) {
      const existingMatched = matched.filter((c) => existsSync(c.path));
      targets = existingMatched.length > 0 ? existingMatched : [matched[0]!];
    } else {
      targets = matched;
    }
  } else {
    targets = candidates.filter((c) => existsSync(c.path));
  }

  const results: SetupClientResult[] = [];

  for (const target of targets) {
    const existed = existsSync(target.path);
    let existingText: string | undefined;
    if (existed) {
      try {
        existingText = readFileSync(target.path, "utf8");
      } catch (error) {
        results.push({
          client: target.client,
          path: target.path,
          format: target.format,
          before: "absent",
          action: "error",
          detail: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
    }

    const details =
      existingText !== undefined
        ? inspectClientConfigDetails(target.format, existingText, cliPath)
        : { state: "absent" as const, isHttp: false, hardened: false };
    const before = details.state;

    const hardened = details.hardened;
    if (before === "here" && (hardened || !repair)) {
      results.push({
        client: target.client,
        path: target.path,
        format: target.format,
        before,
        action: "unchanged",
        ...(hardened ? {} : { detail: `starts without ${HARDEN_FLAG}; pass --repair to add it` }),
      });
      continue;
    }

    if (before === "elsewhere" && !repair) {
      results.push({
        client: target.client,
        path: target.path,
        format: target.format,
        before,
        action: "skipped",
        detail: "points at another copy; pass --repair to update",
      });
      continue;
    }

    if (before === "absent" && repair && !all && !options?.client) {
      results.push({
        client: target.client,
        path: target.path,
        format: target.format,
        before,
        action: "skipped",
        detail: "not registered; pass --all or --client to register",
      });
      continue;
    }

    const action: "registered" | "repaired" = before === "absent" ? "registered" : "repaired";
    let nextText: string;
    try {
      nextText = buildUpdatedConfig(target.format, existingText, cliPath);
    } catch (error) {
      results.push({
        client: target.client,
        path: target.path,
        format: target.format,
        before,
        action: "error",
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const backupPath = existed ? `${target.path}.bak` : undefined;
    if (!dryRun) {
      try {
        if (existed && backupPath) {
          copyFileSync(target.path, backupPath);
        }
        writeFileAtomic(target.path, nextText);
      } catch (error) {
        results.push({
          client: target.client,
          path: target.path,
          format: target.format,
          before,
          action: "error",
          detail: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
    }

    results.push({
      client: target.client,
      path: target.path,
      format: target.format,
      before,
      action,
      ...(backupPath ? { backupPath } : {}),
    });
  }

  return { dryRun, results };
}
