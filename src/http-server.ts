/**
 * Protected local Streamable HTTP MCP server for hushkey (`hushkey serve-http`),
 * designed for single-instance hosting behind a local HTTP MCP gateway while
 * keeping `hushkey mcp` STDIO fully intact.
 *
 * Fails closed: refuses to start without a non-empty bearer token from
 * HUSHKEY_HTTP_TOKEN, --token-file, or HUSHKEY_HTTP_TOKEN_FILE.
 */
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { HARDEN_FLAG, resolveClientName } from "./clients.js";
import { pinAssets } from "./dialog.js";
import { createHushkeyMcpServer } from "./mcp.js";
import { waitForActiveRuns } from "./runner.js";
import { isUnlockedCached, relock } from "./vault.js";
import { VERSION } from "./version.js";

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 18_488;
export const DEFAULT_CLIENT_HEADER = "x-mcp-client";

const MCP_PATH = "/mcp";
const HEALTHZ_PATH = "/healthz";
const ADMIN_SHUTDOWN_PATH = "/admin/shutdown";
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 32;

export interface HushkeyHttpServerOptions {
  host?: string | undefined;
  port?: number | undefined;
  token?: string | undefined;
  tokenFile?: string | undefined;
  clientHeader?: string | undefined;
  allowedHosts?: string[] | undefined;
  /** Maximum number of concurrent in-flight MCP requests (defaults to 32). */
  maxConcurrentRequests?: number | undefined;
  /** Optional hook invoked after `/admin/shutdown` finishes closing the HTTP server. */
  onShutdown?: (() => void) | undefined;
}

export interface HushkeyHttpServerHandle {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly healthUrl: string;
  readonly shutdownUrl: string;
  readonly clientHeader: string;
  readonly allowedHosts: readonly string[];
  /** Gracefully closes the HTTP server and any active in-flight MCP transports. */
  close: () => Promise<void>;
}

class HttpStatusError extends Error {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body?: unknown;

  constructor(status: number, message: string, headers: Record<string, string> = {}, body?: unknown) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
    this.headers = headers;
    this.body = body;
  }
}

function readTokenFile(tokenFile: string, sourceLabel: string): string {
  let content: string;
  try {
    content = readFileSync(tokenFile, "utf8").trim();
  } catch (error) {
    throw new Error(
      `Refusing to start: failed to read ${sourceLabel} (${tokenFile}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!content) {
    throw new Error(`Refusing to start: ${sourceLabel} (${tokenFile}) is empty.`);
  }
  return content;
}

function resolveHttpToken(options?: HushkeyHttpServerOptions): string {
  if (options?.token !== undefined) {
    const trimmed = options.token.trim();
    if (trimmed) return trimmed;
    if (!options.tokenFile?.trim()) {
      throw new Error("Refusing to start: HTTP bearer token is empty.");
    }
  }

  const explicitFile = options?.tokenFile?.trim();
  if (explicitFile) {
    return readTokenFile(explicitFile, "--token-file");
  }

  const envToken = process.env["HUSHKEY_HTTP_TOKEN"]?.trim();
  if (envToken) return envToken;

  const envTokenFile = process.env["HUSHKEY_HTTP_TOKEN_FILE"]?.trim();
  if (envTokenFile) {
    return readTokenFile(envTokenFile, "HUSHKEY_HTTP_TOKEN_FILE");
  }

  throw new Error(
    "Refusing to start: HUSHKEY_HTTP_TOKEN is not set (and neither --token-file nor HUSHKEY_HTTP_TOKEN_FILE is set).\n" +
      "This endpoint can invoke commands with your stored secrets, so it will not listen without a bearer token.\n" +
      "Generate one with:\n" +
      "  node -e \"console.log(require('node:crypto').randomBytes(32).toString('base64url'))\"",
  );
}

function resolveHost(explicit: string | undefined): string {
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (!trimmed) throw new Error("Refusing to start: --host must not be empty.");
    return trimmed;
  }
  const envHost = process.env["HUSHKEY_HTTP_HOST"]?.trim();
  return envHost || DEFAULT_HTTP_HOST;
}

function resolvePort(explicit: number | undefined): number {
  if (explicit !== undefined) {
    if (!Number.isInteger(explicit) || explicit < 0 || explicit > 65_535) {
      throw new Error(`Refusing to start: invalid port ${explicit} (must be an integer between 0 and 65535).`);
    }
    return explicit;
  }
  const rawEnv = process.env["HUSHKEY_HTTP_PORT"]?.trim();
  if (rawEnv !== undefined && rawEnv !== "") {
    if (!/^\d+$/.test(rawEnv)) {
      throw new Error(`Refusing to start: HUSHKEY_HTTP_PORT=${rawEnv} is not a valid port.`);
    }
    const parsed = Number(rawEnv);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
      throw new Error(`Refusing to start: HUSHKEY_HTTP_PORT=${rawEnv} is not a valid port.`);
    }
    return parsed;
  }
  return DEFAULT_HTTP_PORT;
}

function resolveClientHeader(explicit: string | undefined): string {
  if (explicit !== undefined) {
    const normalized = explicit.trim().toLowerCase();
    if (!normalized || !/^[a-z0-9-]+$/.test(normalized)) {
      throw new Error(`Refusing to start: invalid --client-header "${explicit}".`);
    }
    return normalized;
  }
  const rawEnv = process.env["HUSHKEY_CLIENT_HEADER"];
  if (rawEnv !== undefined && rawEnv.trim() !== "") {
    const normalized = rawEnv.trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(normalized)) {
      throw new Error(`Refusing to start: invalid HUSHKEY_CLIENT_HEADER="${rawEnv}".`);
    }
    return normalized;
  }
  return DEFAULT_CLIENT_HEADER;
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function isLoopbackBindHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

function isWildcardBindHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "0.0.0.0" || lower === "::" || lower === "[::]";
}

function jsonRpcRequestKeys(body: unknown): string[] {
  const items = Array.isArray(body) ? body : [body];
  const keys: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = (item as Record<string, unknown>).id;
    if (typeof id === "string" || typeof id === "number") {
      keys.push(`${typeof id}:${String(id)}`);
    }
  }
  return keys;
}

function extractCancelRequestKeys(body: unknown): { isCancelOnly: boolean; keys: string[] } {
  const items = Array.isArray(body) ? body : [body];
  if (items.length === 0) return { isCancelOnly: false, keys: [] };
  const keys: string[] = [];
  let cancelCount = 0;
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.method !== "notifications/cancelled" || rec.id !== undefined) continue;
    cancelCount++;
    const params = rec.params;
    if (params && typeof params === "object" && !Array.isArray(params)) {
      const reqId = (params as Record<string, unknown>).requestId;
      if (typeof reqId === "string" || typeof reqId === "number") {
        keys.push(`${typeof reqId}:${String(reqId)}`);
      }
    }
  }
  return { isCancelOnly: cancelCount > 0 && cancelCount === items.length, keys };
}

/** Constant-time token comparison to avoid timing side channels. */
function tokenMatches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isAuthorized(req: IncomingMessage, expectedToken: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== "string") return false;
  const match = /^bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  return tokenMatches(match[1]!.trim(), expectedToken);
}

function isLoopbackRemote(req: IncomingMessage): boolean {
  const addr = req.socket.remoteAddress ?? "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function hasNonEmptyOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (Array.isArray(origin)) return origin.some((value) => value.trim().length > 0);
  return typeof origin === "string" && origin.trim().length > 0;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const contentLength = req.headers["content-length"];
  if (typeof contentLength === "string" && contentLength.trim() !== "") {
    const parsedLen = Number(contentLength);
    if (Number.isFinite(parsedLen) && parsedLen > MAX_HTTP_BODY_BYTES) {
      throw new HttpStatusError(413, "Payload Too Large", { connection: "close" });
    }
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > MAX_HTTP_BODY_BYTES) {
      throw new HttpStatusError(413, "Payload Too Large", { connection: "close" });
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    throw new HttpStatusError(400, "Parse error", {}, {
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error" },
      id: null,
    });
  }
  const rawText = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw new HttpStatusError(400, "Parse error", {}, {
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error" },
      id: null,
    });
  }
}

/**
 * Creates, pins dialog assets, and starts listening on a protected stateless
 * Streamable HTTP MCP server for hushkey.
 */
export async function createHushkeyHttpServer(options?: HushkeyHttpServerOptions): Promise<HushkeyHttpServerHandle> {
  const token = resolveHttpToken(options);
  const host = resolveHost(options?.host);
  const requestedPort = resolvePort(options?.port);
  const clientHeader = resolveClientHeader(options?.clientHeader);
  const customAllowedHosts = (
    options?.allowedHosts ??
    (process.env["HUSHKEY_HTTP_ALLOWED_HOSTS"] ?? "").split(",")
  )
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const maxConcurrentRequests =
    options?.maxConcurrentRequests !== undefined && Number.isInteger(options.maxConcurrentRequests) && options.maxConcurrentRequests > 0
      ? options.maxConcurrentRequests
      : DEFAULT_MAX_CONCURRENT_REQUESTS;

  if (isWildcardBindHost(host) && customAllowedHosts.length === 0) {
    throw new Error(
      `Refusing to start: binding to wildcard host "${host}" requires explicit --allowed-hosts or HUSHKEY_HTTP_ALLOWED_HOSTS.`,
    );
  }

  let boundPort = requestedPort;
  let loopbackHostsList: string[] = [];
  let loopbackHosts = new Set<string>();
  let effectiveAllowedHosts: string[] = [];
  let allowedHostSet = new Set<string>();

  const refreshAllowedHosts = (actualPort: number): void => {
    boundPort = actualPort;
    loopbackHostsList = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`];
    loopbackHosts = new Set(loopbackHostsList);
    if (customAllowedHosts.length > 0) {
      effectiveAllowedHosts = [...customAllowedHosts];
    } else if (!isLoopbackBindHost(host)) {
      const boundHostEntry = `${formatHostForUrl(host).toLowerCase()}:${actualPort}`;
      effectiveAllowedHosts = [...new Set([...loopbackHostsList, boundHostEntry])];
    } else {
      effectiveAllowedHosts = [...loopbackHostsList];
    }
    allowedHostSet = new Set(effectiveAllowedHosts);
  };

  const isAllowedHostHeader = (req: IncomingMessage): boolean => {
    const reqHost = req.headers.host?.trim().toLowerCase() ?? "";
    return reqHost.length > 0 && allowedHostSet.has(reqHost);
  };

  const isLoopbackHostHeader = (req: IncomingMessage): boolean => {
    const reqHost = req.headers.host?.trim().toLowerCase() ?? "";
    return reqHost.length > 0 && loopbackHosts.has(reqHost);
  };

  const activeClosers = new Set<() => Promise<void>>();
  const activeAbortControllers = new Set<AbortController>();
  const activeMcpRequests = new Set<Promise<void>>();
  const inFlightByRequestId = new Map<string, Set<{ controller: AbortController; cancelScopeKey: string }>>();
  let closePromise: Promise<void> | undefined;

  const httpServer = createServer((req, res) => {
    const task = (async () => {
      try {
        if (hasNonEmptyOrigin(req)) {
          sendJson(res, 403, { error: "forbidden origin" });
          return;
        }
        if (!isAllowedHostHeader(req)) {
          sendJson(res, 403, { error: "forbidden host" });
          return;
        }
        if (typeof req.headers.host === "string") {
          req.headers.host = req.headers.host.trim().toLowerCase();
        }

        const pathname = req.url?.split("?")[0] ?? "/";
        if (pathname === HEALTHZ_PATH) {
          if (req.method !== "GET") {
            res.setHeader("allow", "GET");
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            service: "hushkey",
            version: VERSION,
            transport: "streamable-http",
            hardened: process.execArgv.includes(HARDEN_FLAG),
            activeRequests: activeMcpRequests.size,
            unlockedCached: isUnlockedCached(),
          });
          return;
        }

        if (pathname === ADMIN_SHUTDOWN_PATH) {
          if (req.method !== "POST") {
            res.setHeader("allow", "POST");
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          if (!isLoopbackRemote(req) || !isLoopbackHostHeader(req)) {
            sendJson(res, 403, { error: "forbidden" });
            return;
          }
          if (!isAuthorized(req, token)) {
            res.setHeader("www-authenticate", 'Bearer realm="hushkey"');
            sendJson(res, 401, { error: "unauthorized" });
            return;
          }
          let triggered = false;
          const triggerShutdown = () => {
            if (triggered) return;
            triggered = true;
            setImmediate(() => {
              void closeServer().finally(() => {
                options?.onShutdown?.();
              });
            });
          };
          res.once("finish", triggerShutdown);
          res.once("close", triggerShutdown);
          sendJson(res, 200, { ok: true, shuttingDown: true }, { connection: "close" });
          return;
        }

        if (pathname !== MCP_PATH && pathname !== "/") {
          sendJson(res, 404, { error: "not found" });
          return;
        }

        if (!isAuthorized(req, token)) {
          res.setHeader("www-authenticate", 'Bearer realm="hushkey"');
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }

        if (req.method === "DELETE") {
          sendJson(res, 200, { ok: true });
          return;
        }

        if (req.method !== "POST") {
          res.setHeader("allow", "POST, DELETE");
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }

        const parsedBody = await readBody(req);
        if (!req.complete || res.destroyed || res.closed || req.socket.destroyed) return;

        const rawClientHeader = req.headers[clientHeader];
        const headerVal = typeof rawClientHeader === "string" ? rawClientHeader.trim() : "";
        const resolvedHeaderClient =
          headerVal && headerVal.toLowerCase() !== "default"
            ? resolveClientName(headerVal, undefined)
            : undefined;
        const identified = Boolean(resolvedHeaderClient);
        const effectiveClient = identified ? resolvedHeaderClient! : "HTTP client";
        const rawSessionId = req.headers["mcp-session-id"];
        const sessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
        const cancelScopeKey = sessionId ? `session:${sessionId}` : headerVal ? `client:${headerVal}` : "";

        // Forward stateless MCP cancellation notifications (single or batched) to matching in-flight requests.
        const cancelInfo = extractCancelRequestKeys(parsedBody);
        if (cancelInfo.keys.length > 0) {
          for (const key of cancelInfo.keys) {
            const entries = inFlightByRequestId.get(key);
            if (entries && entries.size > 0) {
              for (const entry of entries) {
                if (entry.cancelScopeKey === cancelScopeKey) {
                  entry.controller.abort();
                }
              }
            }
          }
        }
        if (cancelInfo.isCancelOnly) {
          res.writeHead(202);
          res.end();
          return;
        }

        if (activeMcpRequests.size >= maxConcurrentRequests) {
          sendJson(res, 503, { error: "too many concurrent requests" }, { "retry-after": "1" });
          return;
        }

        const requestController = new AbortController();
        activeAbortControllers.add(requestController);

        const requestKeys = jsonRpcRequestKeys(parsedBody);
        const inFlightEntry = requestKeys.length > 0 ? { controller: requestController, cancelScopeKey } : undefined;
        if (inFlightEntry) {
          for (const requestKey of requestKeys) {
            let set = inFlightByRequestId.get(requestKey);
            if (!set) {
              set = new Set();
              inFlightByRequestId.set(requestKey, set);
            }
            set.add(inFlightEntry);
          }
        }

        // Stateless: fresh MCP server and transport per request. Never falls back to parentProcessName() or process.cwd().
        const server: McpServer = createHushkeyMcpServer(
          async () => effectiveClient,
          { requireCwd: true, allowTemporaryGrants: identified, signal: requestController.signal },
        );

        const transport = new StreamableHTTPServerTransport({
          enableDnsRebindingProtection: true,
          allowedHosts: effectiveAllowedHosts,
        });

        let pairClosePromise: Promise<void> | undefined;
        const closePair = (): Promise<void> => {
          if (pairClosePromise) return pairClosePromise;
          pairClosePromise = (async () => {
            try {
              await transport.close().catch(() => undefined);
              await server.close().catch(() => undefined);
            } finally {
              activeClosers.delete(closePair);
            }
          })();
          return pairClosePromise;
        };
        activeClosers.add(closePair);

        requestController.signal.addEventListener(
          "abort",
          () => {
            void closePair();
          },
          { once: true },
        );

        res.on("close", () => {
          if (!res.writableEnded) {
            requestController.abort();
          }
          void closePair();
        });

        const mcpWork = (async () => {
          try {
            // StreamableHTTPServerTransport defines onclose/onerror/onmessage as getter/setter pairs
            // accepting `T | undefined`, which exactOptionalPropertyTypes rejects against Transport's
            // optional properties; the runtime shape matches Transport cleanly.
            await server.connect(transport as unknown as Transport);
            await transport.handleRequest(req, res, parsedBody);
          } finally {
            activeAbortControllers.delete(requestController);
            if (inFlightEntry) {
              for (const requestKey of requestKeys) {
                const set = inFlightByRequestId.get(requestKey);
                if (set) {
                  set.delete(inFlightEntry);
                  if (set.size === 0) inFlightByRequestId.delete(requestKey);
                }
              }
            }
            await closePair();
          }
        })();
        activeMcpRequests.add(mcpWork);
        try {
          await mcpWork;
        } finally {
          activeMcpRequests.delete(mcpWork);
        }
      } catch (error) {
        if (!res.headersSent) {
          if (error instanceof HttpStatusError) {
            sendJson(res, error.status, error.body ?? { error: error.message }, error.headers);
          } else {
            sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
          }
        } else {
          res.end();
        }
      }
    })();
    void task;
  });

  const closeServer = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      const closed = new Promise<void>((resolve) => {
        if (!httpServer.listening) {
          resolve();
          return;
        }
        httpServer.close(() => resolve());
      });
      httpServer.closeIdleConnections();

      // Abort any in-flight MCP requests and close their transports so running commands stop promptly.
      for (const controller of Array.from(activeAbortControllers)) {
        controller.abort();
      }
      if (activeClosers.size > 0) {
        await Promise.allSettled(Array.from(activeClosers, (close) => close()));
      }

      // Wait for in-flight runCaptured calls to delete temp secret files and flush audit logs.
      await waitForActiveRuns(4000);
      if (activeMcpRequests.size > 0) {
        let reqTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled(Array.from(activeMcpRequests)),
          new Promise<void>((resolve) => {
            reqTimer = setTimeout(resolve, 1000);
            reqTimer.unref();
          }),
        ]);
        if (reqTimer) clearTimeout(reqTimer);
      }

      let timedOut = false;
      let forceTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<void>((resolve) => {
        forceTimer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, 2000);
        forceTimer.unref();
      });

      await Promise.race([closed, timeoutPromise]);
      if (forceTimer) clearTimeout(forceTimer);

      if (timedOut) {
        httpServer.closeAllConnections();
        await Promise.race([
          closed,
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 200);
            timer.unref();
          }),
        ]);
      }

      // Zeroize any cached master key held in memory before exiting.
      relock();
    })();
    return closePromise;
  };

  // Pin dialog assets before accepting requests so approval windows match the running code.
  pinAssets();

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      httpServer.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      httpServer.off("error", onError);
      const address = httpServer.address();
      if (!address || typeof address === "string") {
        reject(new Error("HTTP server did not bind to a TCP port."));
        return;
      }
      refreshAllowedHosts(address.port);
      resolve();
    };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    httpServer.listen(requestedPort, host);
  });

  const baseUrl = `http://${formatHostForUrl(host)}:${boundPort}`;
  return {
    server: httpServer,
    host,
    port: boundPort,
    url: `${baseUrl}${MCP_PATH}`,
    healthUrl: `${baseUrl}${HEALTHZ_PATH}`,
    shutdownUrl: `${baseUrl}${ADMIN_SHUTDOWN_PATH}`,
    clientHeader,
    allowedHosts: [...effectiveAllowedHosts],
    close: closeServer,
  };
}

/**
 * CLI entry point for `hushkey serve-http`: starts the HTTP MCP server with
 * environment defaults and binds SIGINT/SIGTERM for graceful shutdown.
 */
export async function startHttpServer(options?: HushkeyHttpServerOptions): Promise<HushkeyHttpServerHandle> {
  let handle: HushkeyHttpServerHandle | undefined;

  const cleanupSignals = () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };

  const onSignal = () => {
    cleanupSignals();
    void (handle ? handle.close() : Promise.resolve()).finally(() => {
      process.exit(0);
    });
  };

  handle = await createHushkeyHttpServer({
    ...options,
    onShutdown: () => {
      cleanupSignals();
      if (options?.onShutdown) {
        options.onShutdown();
      } else {
        process.exit(0);
      }
    },
  });

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  console.log(`hushkey Streamable HTTP listening on ${handle.url}`);
  console.log("  auth:   Authorization: Bearer <HUSHKEY_HTTP_TOKEN or HUSHKEY_HTTP_TOKEN_FILE>");
  console.log(`  health: ${handle.healthUrl}`);
  if (!process.execArgv.includes(HARDEN_FLAG)) {
    console.log(
      `  WARNING: running without ${HARDEN_FLAG}; another same-user process can attach the Node inspector. Launch with \`node ${HARDEN_FLAG} ...\`.`,
    );
  }
  if (!isLoopbackBindHost(handle.host)) {
    console.log(`  WARNING: bound to ${handle.host}, not loopback; make sure that is deliberate.`);
  }

  return handle;
}
