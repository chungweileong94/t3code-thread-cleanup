#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, globSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import * as sqlite from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const HOME_DIR = homedir();
const T3_HOME = join(HOME_DIR, ".t3");
const USERDATA = join(T3_HOME, "userdata");
const T3_STATE = join(USERDATA, "statev2.sqlite");
const CODEX_HOME = join(HOME_DIR, ".codex");
const CODEX_STATE = join(CODEX_HOME, "state_5.sqlite");
const SIDEBAR_DB = join(CODEX_HOME, "sqlite", "codex.db");
const ROLLOUT_DIRS = ["sessions", "archived_sessions"].map(name => join(CODEX_HOME, name));
const UUID_PATTERN = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const UUID = new RegExp("^" + UUID_PATTERN + "$", "i");
const FINISHED_RUNS = ["completed", "interrupted", "failed", "cancelled", "rolled_back"];
const SIDEBAR_FILTER = "host_id = 'local' AND source_kind = 'vscode' AND missing_candidate = 0";
// DatabaseSync was renamed to Database in Node 26.
const Database = ("Database" in sqlite ? sqlite.Database : sqlite.DatabaseSync) as typeof sqlite.DatabaseSync;

type Thread = {
  id: string;
  updated: string;
  settled: number;
  snoozed: number;
  active: number;
  parent: string | null;
  unpinned: number;
  worktree: string | null;
};
type CodexRow = { id: string; originator: string | null; source: string; rollout: string; updated: number };
type Session = CodexRow & { parent: string | null };
type Inventory = {
  threads: Map<string, Thread>;
  refs: Map<string, Set<string>>;
  sessions: Map<string, Session>;
  children: Map<string, string[]>;
  catalog: Set<string>;
  rollouts: Set<string>;
};

function readDb<T>(path: string, read: (db: sqlite.DatabaseSync) => T): T {
  if (!existsSync(path)) throw new Error("Database missing: " + path);
  const name = path !== SIDEBAR_DB || existsSync(path + "-wal") ? path : pathToFileURL(path).href + "?mode=ro&immutable=1";
  const db = new Database(name, { readOnly: true, timeout: 20000 });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function readThreads(includeRefs = true) {
  return readDb(T3_STATE, db => {
    db.exec("BEGIN");
    const rows = db.prepare(`
      SELECT t.thread_id AS id, t.updated_at AS updated,
             json_extract(t.payload_json, '$.settledOverride') = 'settled'
               AND json_type(t.payload_json, '$.settledAt') = 'text'
               AND julianday(json_extract(t.payload_json, '$.settledAt')) IS NOT NULL
               AND json_extract(t.payload_json, '$.unsettledAt') IS NULL AS settled,
             json_type(t.payload_json, '$.snoozedUntil') IS NOT 'null'
               OR json_type(t.payload_json, '$.snoozedAt') IS NOT 'null' AS snoozed,
             EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r
                    WHERE r.thread_id = t.thread_id AND COALESCE(r.status, '') NOT IN (${FINISHED_RUNS.map(() => "?").join(",")})) AS active,
             json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent,
             json_type(t.payload_json, '$.pinnedAt') IS 'null' AS unpinned,
             json_extract(t.payload_json, '$.worktreePath') AS worktree
      FROM orchestration_v2_projection_threads t WHERE t.deleted_at IS NULL
    `).all(...FINISHED_RUNS) as Thread[];
    const threads = new Map(rows.map(row => [row.id, row]));
    const refs = new Map<string, Set<string>>();
    if (!includeRefs) return { threads, refs };
    function addRef(thread: unknown, id: unknown) {
      if (typeof thread !== "string" || !threads.has(thread) || typeof id !== "string" || !UUID.test(id)) return;
      const ids = refs.get(thread) ?? new Set<string>();
      ids.add(id.toLowerCase());
      refs.set(thread, ids);
    }
    // Only the native thread reference identifies a Codex conversation. Other
    // UUIDs in these payloads can identify runs, app threads or messages.
    for (const row of db.prepare(`
      SELECT thread_id, json_extract(payload_json, '$.nativeThreadRef.nativeId') AS id
      FROM orchestration_v2_projection_provider_threads
      WHERE json_extract(payload_json, '$.nativeThreadRef.driver') = 'codex'
    `).iterate()) addRef(row.thread_id, row.id);
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
    if (tables.has("provider_session_runtime")) {
      for (const row of db.prepare(`
        SELECT thread_id, json_extract(resume_cursor_json, '$.threadId') AS id
        FROM provider_session_runtime WHERE provider_name = 'codex'
      `).iterate()) addRef(row.thread_id, row.id);
    }
    if (tables.has("projection_thread_sessions")) {
      for (const row of db.prepare(`
        SELECT thread_id, provider_thread_id, provider_session_id
        FROM projection_thread_sessions WHERE provider_name = 'codex'
      `).iterate()) {
        addRef(row.thread_id, row.provider_thread_id);
        addRef(row.thread_id, row.provider_session_id);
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

function updatedColumn(db: sqlite.DatabaseSync) {
  return db.prepare("PRAGMA table_info(threads)").all().some(row => row.name === "updated_at_ms")
    ? "COALESCE(updated_at_ms, updated_at * 1000)" : "updated_at * 1000";
}

function inventory(): Inventory {
  const { threads, refs } = readThreads();
  const sessions = readDb(CODEX_STATE, db => {
    const rows = db.prepare(`SELECT id, originator, source, rollout_path AS rollout, ${updatedColumn(db)} AS updated FROM threads`)
      .all() as CodexRow[];
    return new Map(rows.map(row => [row.id, { ...row, parent: parentOf(row.source) }]));
  });
  const catalog = existsSync(SIDEBAR_DB)
    ? readDb(SIDEBAR_DB, db => new Set(db.prepare(`SELECT thread_id FROM local_thread_catalog WHERE ${SIDEBAR_FILTER}`)
      .all().map(row => String(row.thread_id))))
    : new Set<string>();
  const rollouts = new Set<string>();
  const suffix = new RegExp(`-(${UUID_PATTERN})\\.jsonl$`, "i");
  for (const dir of ROLLOUT_DIRS.filter(existsSync)) {
    for (const file of globSync("**/rollout-*.jsonl", { cwd: dir })) {
      const id = suffix.exec(file)?.[1];
      if (id) rollouts.add(id.toLowerCase());
    }
  }
  const children = new Map<string, string[]>();
  for (const session of sessions.values()) {
    if (!session.parent) continue;
    const group = children.get(session.parent) ?? [];
    group.push(session.id);
    children.set(session.parent, group);
  }
  return { threads, refs, sessions, children, catalog, rollouts };
}

function descendants(seeds: Iterable<string>, children: Map<string, string[]>): Set<string> {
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

function isEligibleThread(thread: Thread, cutoff: number): boolean {
  return thread.settled === 1 && thread.snoozed === 0 && thread.unpinned === 1 &&
    thread.active === 0 && Date.parse(thread.updated) < cutoff;
}

function oldThreads(threads: Map<string, Thread>, cutoff: number): Set<string> {
  const old = new Set([...threads.values()].filter(t => isEligibleThread(t, cutoff)).map(t => t.id));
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
  return descendants(refs, state.children);
}

function cleanupTargets(state: Inventory, removeThreads: Set<string>) {
  const scope = referencedSessions(state, removeThreads);
  const survivors = [...state.threads.keys()].filter(id => !removeThreads.has(id));
  const protectedIds = referencedSessions(state, survivors);
  const owned = descendants([...state.sessions.values()].filter(s => s.originator === "T3 Code").map(s => s.id),
    state.children);

  const sessions = new Map<string, Session>();
  const sidebar = new Set<string>();
  for (const id of scope) {
    if (protectedIds.has(id)) continue;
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

async function withT3Connection(action: (rpc: Pick<T3Rpc, "visible" | "call">) => Promise<void>): Promise<void> {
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
    "--scope", "orchestration:operate"], 20000);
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

// Save the original scope before dispatch, including descendants whose parent
// may already be gone on retry. A journal never authorizes a T3 thread deletion.
type Pending = { threadId: string; sessions: [string, number][]; sidebar: string[] };
type Plan = ReturnType<typeof cleanupTargets>;

function recordScope(threadId: string, state: Inventory, plan: Plan) {
  const entry: Pending = { threadId, sessions: [], sidebar: [] };
  for (const id of referencedSessions(state, [threadId])) {
    const session = plan.sessions.get(id);
    if (session) entry.sessions.push([id, session.updated]);
    if (plan.sidebar.has(id)) entry.sidebar.push(id);
  }
  if (!entry.sessions.length && !entry.sidebar.length) return;
  const file = join(USERDATA, `thread-cleanup-${randomUUID()}.json`);
  writeFileSync(file + ".tmp", JSON.stringify(entry), { flag: "wx", mode: 0o600, flush: true });
  renameSync(file + ".tmp", file);
  return file;
}

function pendingCleanup(state: Inventory) {
  const files: string[] = [];
  const sessions = new Map<string, Session>();
  const sidebar = new Set<string>();
  const orphanRollouts = new Set<string>();
  const paths = globSync("thread-cleanup-*.json", { cwd: USERDATA })
    .filter(name => UUID.test(name.slice("thread-cleanup-".length, -5)));
  if (!paths.length) return { files, sessions, sidebar, orphanRollouts };
  const protectedIds = referencedSessions(state, state.threads.keys());
  readDb(T3_STATE, db => {
    const deleted = db.prepare("SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NOT NULL");
    for (const name of paths) {
      const file = join(USERDATA, name);
      const entry: Pending = JSON.parse(readFileSync(file, "utf8"));
      // A timeout or crash might have happened before the request reached T3.
      if (!deleted.get(entry.threadId)) continue;
      files.push(file);
      for (const [id, updated] of entry.sessions) {
        if (protectedIds.has(id)) continue;
        const session = state.sessions.get(id);
        if (session && session.updated !== updated) {
          console.warn(`Skipping changed Codex session ${id}`);
        } else if (session) sessions.set(id, session);
        else if (state.rollouts.has(id)) orphanRollouts.add(id);
      }
      for (const id of entry.sidebar) {
        if (UUID.test(id) && !protectedIds.has(id) && state.catalog.has(id)) sidebar.add(id);
      }
    }
  });
  return { files, sessions, sidebar, orphanRollouts };
}

async function deleteThreads(ids: Set<string>, cutoff: number, state: Inventory, plan: Plan, connect = withT3Connection) {
  const deleted = new Set<string>();
  if (!ids.size) return deleted;
  const ordered = [...ids].sort();
  await connect(async rpc => {
    for (let start = 0; start < ordered.length; start += 50) {
      const batch = ordered.slice(start, start + 50);
      const dispatched = [];
      for (const threadId of await rpc.visible(batch)) {
        if (!batch.includes(threadId)) continue;
        const file = recordScope(threadId, state, plan);
        // Keep the last read adjacent to dispatch. T3 has no conditional delete.
        const latest = readThreads(false).threads;
        if (!oldThreads(latest, cutoff).has(threadId) || latest.get(threadId)?.updated !== state.threads.get(threadId)?.updated) {
          if (file) unlinkSync(file);
          continue;
        }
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

function currentSession(id: string) {
  return readDb(CODEX_STATE, db => db.prepare(
    `SELECT ${updatedColumn(db)} AS updated, rollout_path AS rollout FROM threads WHERE id = ?`
  ).get(id));
}

function deleteSessions(targets: Map<string, Session>, execute = run): number {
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
    let reason = "session or rollout still exists";
    let removed = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = currentSession(id);
      if (!current) {
        removed = !existsSync(rollout);
        break;
      }
      if (current.updated !== updated || current.rollout !== rollout) {
        reason = "session changed since planning, skipped";
        break;
      }
      const result = execute("codex", ["delete", "--force", id], 40000, { ...process.env, CODEX_HOME });
      if (!currentSession(id) && !existsSync(rollout)) {
        removed = true;
        break;
      }
      if (result.status !== 0) {
        reason = result.error?.message || result.stderr?.trim() || `codex exited with ${result.status ?? result.signal}`;
        if (result.error) break;
      }
    }
    if (!removed) {
      console.error(`Could not remove Codex session ${id}: ${reason}`);
      errors++;
    }
    if (++completed % 50 === 0) console.log(`Checked ${completed} of ${targets.size} Codex deletions`);
  }
  return errors;
}

function pruneSidebar(targets: Set<string>): number {
  if (!targets.size) return 0;
  if (!existsSync(SIDEBAR_DB)) throw new Error("Codex Desktop sidebar database no longer exists");
  const db = new Database(SIDEBAR_DB, { timeout: 25000, enableForeignKeyConstraints: false });
  try {
    db.exec("BEGIN IMMEDIATE");
    const deleteRow = db.prepare(`DELETE FROM local_thread_catalog WHERE ${SIDEBAR_FILTER} AND thread_id = ?`);
    let removed = 0;
    for (const id of targets) {
      const count = Number(deleteRow.run(id).changes);
      if (count > 1) throw new Error("Unexpected sidebar index row count");
      removed += count;
    }
    db.exec("COMMIT");
    return removed;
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

export async function main(args = process.argv.slice(2), connect = withT3Connection, execute = run, restart = restartDesktop) {
  const { values } = parseArgs({ args, options: {
    days: { type: "string", default: "7" },
    apply: { type: "boolean" },
    "restart-desktop": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log(`Usage: t3code-thread-cleanup [--days N] [--apply] [--restart-desktop]

  --days N           Settled thread inactivity cutoff in days (default: 7)
  --apply            Perform cleanup on this Mac (default: dry run)
  --restart-desktop  Restart an open ChatGPT Desktop after changes (requires --apply)
`);
    return;
  }
  const days = Number(values.days);
  if (!/^\d+$/.test(values.days) || days < 1 || days > 36500) throw new Error("Use an inactivity cutoff of 1–36500 days");
  if (values["restart-desktop"] && !values.apply) throw new Error("--restart-desktop requires --apply");
  const cutoff = Date.now() - days * 86400000;
  const state = inventory();
  const old = oldThreads(state.threads, cutoff);
  const plan = cleanupTargets(state, old);
  const pending = pendingCleanup(state);
  if (pending.files.length) console.log(`Pending cleanup from ${pending.files.length} previous thread deletions: ` +
    `${pending.sessions.size} Codex sessions, ${pending.sidebar.size} desktop index entries`);
  const selected = [...state.threads.values()].filter(t => old.has(t.id));
  const worktrees = new Set(selected.flatMap(t => t.worktree ? [t.worktree] : []));
  console.log(`${values.apply ? "Applying" : "Dry run"} · T3 Code inactivity cutoff ${new Date(cutoff).toISOString()}`);
  console.log(`${old.size} eligible settled T3 Code threads, ` +
    `${plan.sessions.size} Codex sessions, ${plan.sidebar.size} desktop index entries`);
  if (worktrees.size) console.log(`${worktrees.size} associated worktree paths may be subject to T3 Code's cleanup settings.`);
  if (!values.apply || (!old.size && !pending.files.length)) return;

  const deleted = await deleteThreads(old, cutoff, state, plan, connect);
  const current = old.size ? inventory() : state;
  const work = old.size ? pendingCleanup(current) : pending;
  if ([...deleted].some(id => current.threads.has(id))) {
    throw new Error("T3 Code still lists a deleted thread locally. Rerun to verify before Codex cleanup.");
  }
  for (const id of work.orphanRollouts) console.error(`Codex rollout remains without a session: ${id}`);
  const failures = deleteSessions(work.sessions, execute);
  const after = work.sessions.size ? inventory() : current;
  const protectedIds = referencedSessions(after, after.threads.keys());
  const sidebarTargets = new Set([...work.sidebar].filter(id =>
    !protectedIds.has(id) && !after.sessions.has(id) && !after.rollouts.has(id)));
  const removed = pruneSidebar(sidebarTargets);
  console.log(`Removed ${removed} stale desktop index entries`);
  const changed = deleted.size > 0 || removed > 0 || work.sessions.size > failures;
  const restarted = values["restart-desktop"] && changed ? await restart() : undefined;
  if (restarted) console.log("ChatGPT Desktop " + restarted);

  const final = restarted === "restarted." ? inventory() : after;
  const oldRemaining = [...oldThreads(final.threads, cutoff)].filter(id => old.has(id)).length;
  const orphanRemaining = [...work.sessions.keys(), ...work.orphanRollouts]
    .filter(id => final.sessions.has(id) || final.rollouts.has(id)).length;
  const staleRemaining = sidebarTargets.size ? readDb(SIDEBAR_DB, db => {
    const query = db.prepare(`SELECT 1 FROM local_thread_catalog WHERE ${SIDEBAR_FILTER} AND thread_id = ?`);
    return [...sidebarTargets].filter(id => query.get(id)).length;
  }) : 0;
  console.log(`Verified ${oldRemaining} planned old threads, ${orphanRemaining} planned orphan sessions, ` +
    `and ${staleRemaining} stale index entries remain`);
  if (failures || oldRemaining || orphanRemaining || staleRemaining) {
    throw new Error("Cleanup verification found remaining items. See the counts above.");
  }
  for (const file of work.files) unlinkSync(file);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error("t3code-thread-cleanup: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}
