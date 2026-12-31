import { record } from "./audit.js";
import { preferEnglishUi, promptForAction, promptForDelete, type ActionTexts, type DeleteDecision } from "./dialog.js";
import { deleteSecret, expiryToDate, getMeta, listSecrets, normalizeGroup, normalizeName, renameSecret, updateSecret, type Expiry, type SecretMeta } from "./vault.js";

/**
 * The one place that decides which changes to stored secrets need the user's click, asks for it,
 * makes the change and writes the log line. The CLI and the MCP server both go through here, so a
 * change cannot be guarded on one path and unguarded on the other. The manager window (`hushkey ui`)
 * is the exception: there the user is the one clicking.
 *
 * Asked every time: deleting, renaming, shortening a lifetime (a delayed delete), overwriting a
 * value nobody is typing into a window, and exporting to a public key.
 * Not asked, only logged: purpose, group, a longer lifetime, turning "ask before use" on.
 * Never available here: turning "ask before use" off.
 */

export type Decision = DeleteDecision;

/** Who is asking; shown in the window and written to the log. */
export interface Actor {
  client?: string | undefined;
  signal?: AbortSignal | undefined;
}

const zhWho = (actor: Actor) => actor.client ?? "有程序";
const enWho = (actor: Actor) => actor.client ?? "A program";

type Named = { name: string; purpose?: string | undefined };

function ask(
  actor: Actor,
  secrets: Named[],
  zh: ActionTexts,
  en: ActionTexts,
  options?: { needsUnlock?: boolean | undefined },
): Promise<Decision> {
  return promptForAction({
    texts: { zh, en },
    secrets,
    client: actor.client,
    signal: actor.signal,
    ...(options?.needsUnlock !== undefined ? { needsUnlock: options.needsUnlock } : {}),
  });
}

function refused(actor: Actor, what: string, names: string[], decision: Exclude<Decision, "approved">): void {
  record({ event: "denied", secrets: names, client: actor.client, command: what, approval: decision });
}

/** Deletes the named secrets after one confirmation that lists them all. Names that are not stored come back under `missing`. */
export async function removeSecrets(rawNames: string[], actor: Actor): Promise<{ decision: Decision; deleted: string[]; missing: string[] }> {
  const names = [...new Set(rawNames.map((raw) => normalizeName(raw)))];
  const stored = new Map((await listSecrets()).map((meta) => [meta.name, meta]));
  const targets = names.filter((name) => stored.has(name));
  const missing = names.filter((name) => !stored.has(name));
  if (targets.length === 0) return { decision: "approved", deleted: [], missing };
  const only = targets[0]!;
  const decision =
    targets.length === 1
      ? await promptForDelete({ name: only, purpose: stored.get(only)?.purpose, client: actor.client, signal: actor.signal })
      : await ask(
          actor,
          targets.map((name) => ({ name, purpose: stored.get(name)?.purpose })),
          { from: `${zhWho(actor)} 请求删除密钥`, title: `确认删除这 ${targets.length} 把密钥吗`, approve: "全部删除", approved: "已删除" },
          { from: `${enWho(actor)} wants to delete secrets`, title: `Delete these ${targets.length} secrets?`, approve: "Delete all", approved: "Deleted" },
          { needsUnlock: false },
        );
  if (decision !== "approved") {
    refused(actor, "delete", targets, decision);
    return { decision, deleted: [], missing };
  }
  const deleted: string[] = [];
  for (const name of targets) {
    if (!(await deleteSecret(name))) continue;
    deleted.push(name);
    record({ event: "delete", secrets: [name], client: actor.client });
  }
  return { decision, deleted, missing };
}

/** Renames a secret after confirmation. Throws when the source is missing or the target name is taken. */
export async function renameWithConsent(rawFrom: string, rawTo: string, actor: Actor): Promise<{ decision: Decision; name: string }> {
  const [from, to] = [normalizeName(rawFrom), normalizeName(rawTo)];
  const current = await getMeta(from);
  if (!current) throw new Error(`Not stored or expired: ${from}`);
  if (from === to) return { decision: "approved", name: from };
  if (await getMeta(to)) throw new Error(`${to} already exists.`);
  const decision = await ask(
    actor,
    [{ name: from, purpose: current.purpose }],
    { from: `${zhWho(actor)} 请求改名`, title: `把这把密钥改名为 ${to} 吗`, approve: "改名", approved: "已改名", warn: "用旧名字的命令会找不到它，已有的临时放行不会带过去。" },
    {
      from: `${enWho(actor)} wants to rename a secret`,
      title: `Rename this secret to ${to}?`,
      approve: "Rename",
      approved: "Renamed",
      warn: "Commands that use the old name will no longer find it, and time-bounded approvals do not carry over.",
    },
  );
  if (decision !== "approved") {
    refused(actor, `rename to ${to}`, [from], decision);
    return { decision, name: from };
  }
  const caller = actor.client ? `${actor.client} · ` : "Hushkey · ";
  const reason = preferEnglishUi()
    ? `${caller}Unlock to rename approved secret (${from} -> ${to})`
    : `${caller}解锁以完成密钥改名 (${from} → ${to})`;
  await renameSecret(from, to, actor.signal, reason);
  record({ event: "rename", secrets: [from, to], client: actor.client });
  return { decision, name: to };
}

export interface DetailChanges {
  /** An empty string clears it. */
  purpose?: string | undefined;
  /** An empty string clears it. */
  group?: string | undefined;
  /** New lifetime, counted from now. */
  expires?: Expiry | undefined;
  /** Only `true`: require approval before each use. Turning it off is the user's switch in the manager. */
  confirm?: true | undefined;
}

/**
 * Changes details without touching the value. A lifetime that ends sooner than the current one
 * deletes the secret when it runs out, so it takes the same click as a delete.
 */
export async function changeDetails(rawName: string, changes: DetailChanges, actor: Actor): Promise<{ decision: Decision; changed: string[]; meta: SecretMeta }> {
  const name = normalizeName(rawName);
  const existing = await getMeta(name);
  if (!existing) throw new Error(`Not stored or expired: ${name}`);
  const expiresAt = changes.expires === undefined ? undefined : expiryToDate(changes.expires);
  const shortens = typeof expiresAt === "string" && (existing.expiresAt === null || Date.parse(expiresAt) < Date.parse(existing.expiresAt));
  if (shortens) {
    const decision = await ask(
      actor,
      [{ name, purpose: existing.purpose }],
      { from: `${zhWho(actor)} 请求缩短有效期`, title: `让这把密钥在 ${changes.expires} 后过期吗`, approve: "缩短", approved: "已缩短", warn: "到期后这把密钥会被删除，无法找回。" },
      {
        from: `${enWho(actor)} wants to shorten a lifetime`,
        title: `Let this secret expire in ${changes.expires}?`,
        approve: "Shorten",
        approved: "Shortened",
        warn: "When the time is up the secret is deleted and cannot be brought back.",
      },
    );
    if (decision !== "approved") {
      refused(actor, `expires=${changes.expires}`, [name], decision);
      return { decision, changed: [], meta: existing };
    }
  }
  const turnOn = changes.confirm === true && !existing.confirm;
  const changed = [
    ...(changes.purpose !== undefined && changes.purpose.trim() !== (existing.purpose ?? "") ? ["purpose"] : []),
    ...(changes.group !== undefined && (normalizeGroup(changes.group) ?? "") !== (existing.group ?? "") ? [`group=${normalizeGroup(changes.group) ?? ""}`] : []),
    ...(expiresAt !== undefined ? [`expires=${changes.expires}`] : []),
    ...(turnOn ? ["confirm=true"] : []),
  ];
  if (changed.length === 0) return { decision: "approved", changed, meta: existing };
  const caller = actor.client ? `${actor.client} · ` : "Hushkey · ";
  const reason = preferEnglishUi()
    ? `${caller}Unlock to update ${shortens ? "approved " : ""}secret (${name})`
    : `${caller}解锁以修改密钥 (${name})`;
  const meta = await updateSecret(
    name,
    {
      ...(changes.purpose !== undefined ? { purpose: changes.purpose.trim() } : {}),
      ...(changes.group !== undefined ? { group: changes.group } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(turnOn ? { confirm: true } : {}),
    },
    actor.signal,
    reason,
  );
  record({ event: "update", secrets: [name], client: actor.client, detail: changed.join(", ") });
  return { decision: "approved", changed, meta };
}

/** Asks before stored values are replaced by ones nobody typed into a hushkey window (stdin, a file). */
export async function confirmOverwrite(existing: Named[], actor: Actor, options: { turnsOffAsking?: boolean | undefined } = {}): Promise<Decision> {
  const many = existing.length > 1;
  const decision = await ask(
    actor,
    existing,
    {
      from: `${zhWho(actor)} 请求覆盖已有密钥`,
      title: many ? `用新值覆盖这 ${existing.length} 把密钥吗` : "用新值覆盖这把密钥吗",
      approve: "覆盖",
      approved: "已覆盖",
      warn: options.turnsOffAsking ? "原来的值会被替换，并且关闭「使用前问我」。" : "原来的值会被替换，无法找回。",
    },
    {
      from: `${enWho(actor)} wants to overwrite ${many ? "stored secrets" : "a stored secret"}`,
      title: many ? `Replace these ${existing.length} secrets with new values?` : "Replace this secret with a new value?",
      approve: "Overwrite",
      approved: "Overwritten",
      warn: options.turnsOffAsking ? "The old value is replaced, and asking before use is turned off." : "The old value is replaced and cannot be brought back.",
    },
  );
  if (decision !== "approved") {
    refused(
      actor,
      "overwrite",
      existing.map((item) => item.name),
      decision,
    );
  }
  return decision;
}

/** Asks before every secret is written out encrypted to a public key: whoever holds the private key reads them all. */
export async function confirmExportToKey(all: Named[], recipient: string, file: string, actor: Actor): Promise<Decision> {
  const short = `${recipient.slice(0, 16)}…`;
  const decision = await ask(
    actor,
    all,
    {
      from: `${zhWho(actor)} 请求导出全部密钥`,
      title: `把全部 ${all.length} 条密钥导出给这把公钥吗`,
      approve: "导出",
      approved: "已导出",
      warn: `接收方指纹 ${short}，写入 ${file}。持有对应私钥的人能解开全部密钥。`,
    },
    {
      from: `${enWho(actor)} wants to export every secret`,
      title: `Export all ${all.length} secrets to this public key?`,
      approve: "Export",
      approved: "Exported",
      warn: `Recipient ${short}, written to ${file}. Whoever holds the matching private key can read every secret.`,
    },
  );
  if (decision !== "approved") {
    refused(
      actor,
      `export to ${recipient.slice(0, 16)}`,
      all.map((item) => item.name),
      decision,
    );
  }
  return decision;
}
