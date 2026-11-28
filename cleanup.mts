#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, globSync, openSync, readFileSync, realpathSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import * as sqlite from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const HOME_DIR = homedir();
const T3_HOME = join(HOME_DIR, ".t3");
const CODEX_HOME = join(HOME_DIR, ".codex");
const CODEX_STATE = join(CODEX_HOME, "state_5.sqlite");
const SIDEBAR_DB = join(CODEX_HOME, "sqlite", "codex.db");
const ROLLOUT_DIRS = ["sessions", "archived_sessions"].map(name => join(CODEX_HOME, name));
const UUID_PATTERN = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const UUID = new RegExp("^" + UUID_PATTERN + "$", "i");
const ACTIVE_RUNS = ["preparing", "queued", "starting", "running", "waiting"];
const SIDEBAR_FILTER = "host_id = 'local' AND source_kind = 'vscode' AND missing_candidate = 0";
// DatabaseSync was renamed to Database in Node 26.
const Database = ("Database" in sqlite ? sqlite.Database : sqlite.DatabaseSync) as typeof sqlite.DatabaseSync;

type Thread = { id: string; updated: string; settledOverride: string | null; active: number; parent: string | null; pinned: number; worktree: string | null };
type CodexRow = { id: string; originator: string | null; source: string; rollout: string; updated: number };
type Session = CodexRow & { parent: string | null };
type Inventory = {
  threads: Map<string, Thread>;
  refs: Map<string, Set<string>>;
  sessions: Map<string, Session>;
  catalog: Set<string>;
  rollouts: Set<string>;
};

function readDb<T>(path: string, read: (db: sqlite.DatabaseSync) => T): T {
  if (!existsSync(path)) throw new Error("Database missing: " + path);
  const name = existsSync(path + "-wal") ? path : pathToFileURL(path).href + "?mode=ro&immutable=1";
  const db = new Database(name, { readOnly: true, timeout: 20000 });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function readThreads(includeRefs = true) {
  return readDb(join(T3_HOME, "userdata", "statev2.sqlite"), db => {
    const rows = db.prepare(`
      SELECT t.thread_id AS id, t.updated_at AS updated,
             json_extract(t.payload_json, '$.settledOverride') AS settledOverride,
             EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r
                    WHERE r.thread_id = t.thread_id AND r.status IN (${ACTIVE_RUNS.map(() => "?").join(",")})) AS active,
             json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent,
             json_extract(t.payload_json, '$.pinnedAt') IS NOT NULL AS pinned,
             json_extract(t.payload_json, '$.worktreePath') AS worktree
      FROM orchestration_v2_projection_threads t WHERE t.deleted_at IS NULL
    `).all(...ACTIVE_RUNS) as Thread[];
    const threads = new Map(rows.map(row => [row.id, row]));
    const refs = new Map<string, Set<string>>();
    if (!includeRefs) return { threads, refs };
    const candidates = ["payload_json", "resume_cursor_json", "runtime_payload_json", "session_id",
      "provider_session_id", "provider_thread_id"];
    for (const table of ["orchestration_v2_projection_provider_threads", "orchestration_v2_projection_provider_sessions",
      "provider_session_runtime", "projection_thread_sessions"]) {
      const fields = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
      const columns = candidates.filter(column => fields.has(column));
      if (!columns.length || !fields.has("thread_id")) continue;
      for (const { thread_id, ...payloads } of db.prepare(`SELECT thread_id,${columns.join(",")} FROM ${table}`).iterate()) {
        if (typeof thread_id !== "string" || !threads.has(thread_id)) continue;
        const ids = refs.get(thread_id) ?? new Set<string>();
        for (const value of Object.values(payloads)) {
          if (typeof value !== "string") continue;
          for (const match of value.match(new RegExp(UUID_PATTERN, "gi")) ?? []) ids.add(match.toLowerCase());
        }
        refs.set(thread_id, ids);
      }
    }
    return { threads, refs };
  });
}

function parentOf(source: string): string | null {
  if (!source.startsWith("{")) return null;
  try {
    const parent: unknown = JSON.parse(source)?.subagent?.thread_spawn?.parent_thread_id;
    return typeof parent === "string" ? parent : null;
  } catch {
    return null;
  }
}

function inventory(): Inventory {
  const { threads, refs } = readThreads();
  const sessions = readDb(CODEX_STATE, db => {
    const rows = db.prepare("SELECT id, originator, source, rollout_path AS rollout, updated_at AS updated FROM threads")
      .all() as CodexRow[];
    return new Map(rows.map(row => [row.id, { ...row, parent: parentOf(row.source) }]));
  });
  const catalog = existsSync(SIDEBAR_DB)
    ? readDb(SIDEBAR_DB, db => new Set(db.prepare(`SELECT thread_id FROM local_thread_catalog WHERE ${SIDEBAR_FILTER}`)
      .all().map(row => String(row.thread_id))))
    : new Set<string>();
  const rollouts = new Set(ROLLOUT_DIRS.flatMap(dir => existsSync(dir)
    ? globSync("**/rollout-*.jsonl", { cwd: dir }).map(file => file.slice(-42, -6))
    : []));
  return { threads, refs, sessions, catalog, rollouts };
}

function descendants(seeds: Iterable<string>, sessions: Map<string, Session>): Set<string> {
  const children = new Map<string, string[]>();
  for (const session of sessions.values()) {
    if (!session.parent) continue;
    const group = children.get(session.parent) ?? [];
    group.push(session.id);
    children.set(session.parent, group);
  }
  const found = new Set(seeds);
  const pending = [...found];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    for (const child of children.get(parent) ?? []) {
      if (found.has(child)) continue;
      found.add(child);
      pending.push(child);
    }
  }
  return found;
}

function oldThreads(threads: Map<string, Thread>, cutoff: number): Set<string> {
  const old = new Set([...threads.values()].filter(t => t.settledOverride === "settled" && !t.active && Date.parse(t.updated) < cutoff).map(t => t.id));
  for (const thread of threads.values()) {
    if (old.has(thread.id)) continue;
    let parent = thread.parent;
    // A retained child can still depend on its parent's context.
    while (parent && old.delete(parent)) parent = threads.get(parent)?.parent ?? null;
  }
  return old;
}

function referencedSessions(state: Inventory, threadIds: Iterable<string>): Set<string> {
  const refs = [...threadIds].flatMap(id => [...(state.refs.get(id) ?? [])]);
  return descendants(refs, state.sessions);
}

function cleanupTargets(state: Inventory, scope: Set<string>, removeThreads = new Set<string>()) {
  const survivors = [...state.threads.keys()].filter(id => !removeThreads.has(id));
  const protectedIds = referencedSessions(state, survivors);
  const owned = descendants([...state.sessions.values()].filter(s => s.originator === "T3 Code").map(s => s.id),
    state.sessions);
  const eligible = [...scope].filter(id => !protectedIds.has(id));
  const sessions = new Map<string, Session>();
  const sidebar = new Set<string>();
  for (const id of eligible) {
    const session = state.sessions.get(id);
    if (session && owned.has(id)) sessions.set(id, session);
    if (state.catalog.has(id) && UUID.test(id) &&
        (sessions.has(id) || (!session && !state.rollouts.has(id)))) sidebar.add(id);
  }
  return { sessions, sidebar };
}

function run(name: string, args: string[], timeout: number, env = process.env) {
  const base = ["/opt/homebrew/bin", "/usr/local/bin"].find(dir => existsSync(join(dir, name)));
  const result = spawnSync(name, args, { env, encoding: "utf8", timeout });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" && base) {
    return spawnSync(join(base, name), args, { env, encoding: "utf8", timeout });
  }
  return result;
}

function checked(name: string, args: string[], timeout: number): string {
  const result = run(name, args, timeout);
  if (result.status !== 0) throw new Error(name + " failed: " + (result.error?.message ?? result.stderr.trim()));
  return result.stdout;
}

async function withT3Connection<T>(write: boolean, action: (rpc: T3Rpc) => Promise<T>): Promise<T> {
  const { origin } = JSON.parse(readFileSync(join(T3_HOME, "userdata", "server-runtime.json"), "utf8"));
  const address = new URL(origin);
  if (address.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(address.hostname) ||
      address.username || address.password) {
    throw new Error("Expected a loopback HTTP origin for the local T3 Code server");
  }
  const authArgs = ["auth", "session"];
  const flags = ["--base-dir", T3_HOME];
  const issue = run("t3", [...authArgs, "issue", ...flags, "--json", "--ttl", "30m",
    "--label", "T3 Code thread cleanup", "--scope", "orchestration:read",
    ...(write ? ["--scope", "orchestration:operate"] : [])], 20000);
  if (issue.status !== 0) throw new Error("T3 Code CLI could not issue a scoped session");
  let auth: { sessionId: string; token: string };
  try {
    auth = JSON.parse(issue.stdout);
    if (!auth.sessionId || !auth.token) throw new Error();
  } catch {
    throw new Error("T3 Code CLI returned an unreadable scoped session response");
  }
  let socket: WebSocket | undefined;
  try {
    const response = await fetch(new URL("/api/auth/websocket-ticket", address), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Bearer " + auth.token, "x-t3-orchestration-protocol": "2" },
    });
    if (!response.ok) throw new Error("T3 Code ticket request failed with HTTP " + response.status);
    const { ticket } = await response.json() as { ticket: string };
    if (!ticket) throw new Error("T3 Code returned an empty WebSocket ticket");
    const url = new URL("/ws", address);
    url.protocol = "ws:";
    url.search = new URLSearchParams({ orchestrationProtocol: "2", wsTicket: ticket }).toString();
    socket = new WebSocket(url);
    const connection = socket;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("T3 Code WebSocket connection timed out")), 10000);
      connection.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      connection.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("T3 Code WebSocket connection failed"));
      }, { once: true });
    });
    return await action(new T3Rpc(socket));
  } finally {
    socket?.close();
    const revoked = run("t3", [...authArgs, "revoke", ...flags, auth.sessionId], 20000);
    if (revoked.status !== 0) console.error("Temporary T3 Code session could not be revoked. It will expire automatically.");
  }
}

type RpcReply = { _tag: string; requestId: string; exit?: { _tag: string; value: unknown } };

class T3Rpc {
  private socket: WebSocket;
  private requestCount = 0;

  constructor(socket: WebSocket) {
    this.socket = socket;
  }

  call<T>(tag: string, payload: object): Promise<T> {
    const id = String(++this.requestCount);
    const socket = this.socket;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => fail("T3 Code RPC timed out during " + tag), 25000);
      function cleanup() {
        clearTimeout(timer);
        socket.removeEventListener("message", onMessage);
        socket.removeEventListener("close", onClose);
      }
      function fail(message: string) {
        cleanup();
        reject(new Error(message));
      }
      function onClose() {
        fail("T3 Code ended the connection during " + tag);
      }
      function onMessage(event: MessageEvent) {
        try {
          const frame = JSON.parse(event.data as string) as RpcReply | RpcReply[];
          const match = (Array.isArray(frame) ? frame : [frame])
            .find(reply => reply._tag === "Exit" && String(reply.requestId) === id);
          if (!match) return;
          if (match.exit?._tag !== "Success") return fail("T3 Code rejected " + tag);
          cleanup();
          resolve(match.exit.value as T);
        } catch {
          fail("T3 Code returned an unreadable reply during " + tag);
        }
      }
      socket.addEventListener("message", onMessage);
      socket.addEventListener("close", onClose, { once: true });
      try {
        socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      } catch {
        fail("Could not send T3 Code RPC " + tag);
      }
    });
  }

  async visible(threadIds: string[]): Promise<string[]> {
    return Object.keys(await this.call<Record<string, string>>("orchestration.getThreadTitles", { threadIds }));
  }
}

async function deleteThreads(ids: Set<string>, cutoff: number): Promise<Set<string>> {
  const deleted = new Set<string>();
  if (!ids.size) return deleted;
  const ordered = [...ids].sort();
  await withT3Connection(true, async rpc => {
    for (let start = 0; start < ordered.length; start += 50) {
      const batch = ordered.slice(start, start + 50);
      const dispatched = [];
      for (const threadId of await rpc.visible(batch)) {
        if (!ids.has(threadId) || !oldThreads(readThreads(false).threads, cutoff).has(threadId)) continue;
        const receipt = await rpc.call<{ sequence: number }>("orchestration.dispatchCommand", {
          type: "thread.delete", commandId: randomUUID(), threadId,
        });
        if (!Number.isInteger(receipt?.sequence)) throw new Error("T3 Code did not return a deletion receipt");
        dispatched.push(threadId);
      }
      if (dispatched.length && (await rpc.visible(dispatched)).length) throw new Error("Deleted threads remain visible in T3 Code");
      for (const id of dispatched) deleted.add(id);
      console.log(`Confirmed ${deleted.size} T3 Code thread deletions`);
    }
  });
  return deleted;
}

function sessionUpdated(id: string) {
  return readDb(CODEX_STATE, db => db.prepare("SELECT updated_at FROM threads WHERE id = ?").get(id)?.updated_at);
}

function deleteSessions(targets: Map<string, Session>): number {
  const roots = ROLLOUT_DIRS.filter(existsSync).map(path => realpathSync(path));
  for (const { id, rollout } of targets.values()) {
    const path = existsSync(rollout) ? realpathSync(rollout) : rollout;
    if (!UUID.test(id) || !isAbsolute(path) || !roots.some(root => {
      const child = relative(root, path);
      return child && child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
    })) throw new Error("Unexpected Codex session ID or rollout path");
  }
  let errors = 0;
  let completed = 0;
  for (const { id, rollout, updated } of targets.values()) {
    const current = sessionUpdated(id);
    if (current === undefined) {
      if (existsSync(rollout)) errors++;
      continue;
    }
    if (current !== updated) throw new Error("A Codex session changed during cleanup. Rerun to refresh the plan.");
    let removed = false;
    for (let retry = 0; retry < 2; retry++) {
      run("codex", ["delete", "--force", id], 40000, { ...process.env, CODEX_HOME });
      removed = sessionUpdated(id) === undefined && !existsSync(rollout);
      if (removed) break;
    }
    if (!removed) errors++;
    if (++completed % 50 === 0) console.log(`Checked ${completed} of ${targets.size} Codex deletions`);
  }
  return errors;
}

function pruneSidebar(targets: Set<string>): { removed: number; backup?: string } {
  if (!targets.size) return { removed: 0 };
  if (!existsSync(SIDEBAR_DB)) throw new Error("Codex Desktop sidebar database no longer exists");
  const db = new Database(SIDEBAR_DB, { timeout: 25000, enableForeignKeyConstraints: false });
  try {
    db.exec("BEGIN IMMEDIATE");
    const rows = db.prepare(`SELECT * FROM local_thread_catalog WHERE ${SIDEBAR_FILTER}`).all()
      .filter(row => typeof row.thread_id === "string" && targets.has(row.thread_id));
    if (!rows.length) return { removed: 0 };
    const stamp = new Date().toISOString().replace(/[-:.]/g, "");
    const backup = join(dirname(SIDEBAR_DB), `sidebar-cleanup-${stamp}.json`);
    const fd = openSync(backup, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(rows));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const deleteRow = db.prepare(`DELETE FROM local_thread_catalog WHERE ${SIDEBAR_FILTER} AND thread_id = ?`);
    const removed = rows.reduce((count, row) => count + Number(deleteRow.run(row.thread_id).changes), 0);
    if (removed !== rows.length) throw new Error("Unexpected sidebar index row count");
    db.exec("COMMIT");
    return { removed, backup };
  } finally {
    db.close();
  }
}

async function restartDesktop(): Promise<string> {
  const running = () => {
    const result = run("pgrep", ["-x", "ChatGPT"], 5000);
    if (result.status !== 0 && result.status !== 1) throw new Error("Could not check whether ChatGPT Desktop is running");
    return result.stdout.trim();
  };
  const original = running();
  if (!original) return "was closed. Skipped restart.";
  checked("osascript", ["-e", "with timeout of 15 seconds",
    "-e", 'tell application id "com.openai.codex" to quit', "-e", "end timeout"], 20000);
  for (let attempt = 0; attempt < 16 && running(); attempt++) await sleep(500);
  if (running()) throw new Error("ChatGPT Desktop did not quit cleanly");
  checked("open", ["-a", "/Applications/ChatGPT.app"], 15000);
  for (let attempt = 0; attempt < 20; attempt++) {
    const current = running();
    if (current && current !== original) return "restarted.";
    await sleep(500);
  }
  throw new Error("ChatGPT Desktop did not reopen");
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    days: { type: "string", default: "7" },
    apply: { type: "boolean" },
    "restart-desktop": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log(`Usage: t3code-thread-cleanup [--days N] [--apply] [--restart-desktop]

  --days N           Settled thread inactivity cutoff in days (default: 7)
  --apply            Perform cleanup on this Mac (default: dry run)
  --restart-desktop  Restart ChatGPT Desktop only if it is open
`);
    return;
  }
  const days = Number(values.days);
  if (!/^\d+$/.test(values.days) || days < 1 || days > 36500) throw new Error("Use an inactivity cutoff of 1–36500 days");
  if (values["restart-desktop"] && !values.apply) throw new Error("--restart-desktop requires --apply");
  const cutoff = Date.now() - days * 86400000;
  const state = inventory();
  const old = oldThreads(state.threads, cutoff);
  const { sessions, sidebar } = cleanupTargets(state, referencedSessions(state, old), old);
  const selected = [...state.threads.values()].filter(t => old.has(t.id));
  const worktrees = new Set(selected.flatMap(t => t.worktree ? [t.worktree] : []));
  console.log(`${values.apply ? "Applying" : "Dry run"} · T3 Code inactivity cutoff ${new Date(cutoff).toISOString()}`);
  console.log(`${old.size} settled T3 Code threads (${selected.filter(t => t.pinned).length} pinned), ` +
    `${sessions.size} Codex sessions, ${sidebar.size} desktop index entries`);
  if (worktrees.size) console.log(`${worktrees.size} associated worktree paths may be subject to T3 Code's cleanup settings.`);
  if (!values.apply) return;

  const deleted = await deleteThreads(old, cutoff);
  const scope = referencedSessions(state, deleted);
  const eligible = cleanupTargets(inventory(), scope);
  const targets = new Map([...sessions].filter(([id]) => eligible.sessions.has(id)));
  const failures = deleteSessions(targets);
  const after = inventory();
  const stale = cleanupTargets(after, scope).sidebar;
  const sidebarTargets = new Set([...sidebar].filter(id =>
    stale.has(id) && !after.sessions.has(id) && !after.rollouts.has(id)));
  const result = pruneSidebar(sidebarTargets);
  console.log(`Removed ${result.removed} stale desktop index entries` + (result.backup ? ` · backup ${result.backup}` : ""));
  if (values["restart-desktop"]) console.log("ChatGPT Desktop " + await restartDesktop());

  const final = inventory();
  const oldRemaining = [...oldThreads(final.threads, cutoff)].filter(id => old.has(id)).length;
  const remaining = cleanupTargets(final, scope);
  const orphanRemaining = [...targets.keys()].filter(id =>
    remaining.sessions.has(id) || (final.rollouts.has(id) && !final.sessions.has(id))).length;
  const staleRemaining = [...sidebarTargets].filter(id => remaining.sidebar.has(id)).length;
  console.log(`Verified ${oldRemaining} planned old threads, ${orphanRemaining} planned orphan sessions, ` +
    `and ${staleRemaining} stale index entries remain`);
  if (failures || oldRemaining || orphanRemaining || staleRemaining) {
    throw new Error("Cleanup verification found remaining items. See the counts above.");
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error("t3code-thread-cleanup: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}

export { inventory, restartDesktop, withT3Connection };
