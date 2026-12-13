import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import * as sqlite from "node:sqlite";
import { after, beforeEach, test } from "node:test";

const Database = sqlite.Database ?? sqlite.DatabaseSync;
const home = realpathSync(mkdtempSync(join(tmpdir(), "thread-cleanup-")));
const original = process.env.HOME;
process.env.HOME = home;
assert.equal(homedir(), home);
const { main } = await import("./cleanup.mts");
process.env.HOME = original;

const userdata = join(home, ".t3/userdata");
const sessions = join(home, ".codex/sessions");
const sidebar = join(home, ".codex/sqlite");
const old = "2020-01-01T00:00:00Z";
const settled = { settledOverride: "settled", settledAt: old, pinnedAt: null, snoozedAt: null, snoozedUntil: null };
let t3, codex, catalog, calls, restarts;

function close() {
  for (const db of [t3, codex, catalog]) db?.close();
}
after(() => {
  close();
  rmSync(home, { recursive: true });
});
beforeEach(() => {
  close();
  rmSync(home, { recursive: true });
  for (const dir of [userdata, sessions, sidebar]) mkdirSync(dir, { recursive: true });
  calls = [];
  restarts = 0;
  t3 = new Database(join(userdata, "statev2.sqlite"));
  t3.exec(`
    CREATE TABLE orchestration_v2_projection_threads(thread_id PRIMARY KEY, updated_at, payload_json, deleted_at);
    CREATE TABLE orchestration_v2_projection_runs(thread_id, status);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, payload_json);
  `);
  codex = new Database(join(home, ".codex/state_5.sqlite"));
  codex.exec("CREATE TABLE threads(id PRIMARY KEY, originator, source, rollout_path, updated_at, updated_at_ms)");
  catalog = new Database(join(sidebar, "codex.db"));
  catalog.exec("CREATE TABLE local_thread_catalog(thread_id, host_id, source_kind, missing_candidate)");
});

function thread(id, fields = {}, updated = old) {
  t3.prepare("INSERT OR REPLACE INTO orchestration_v2_projection_threads VALUES (?,?,?,NULL)")
    .run(id, updated, JSON.stringify({ ...settled, ...fields }));
}
function ref(threadId, id, extra = {}) {
  t3.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?,?)")
    .run(threadId, JSON.stringify({ nativeThreadRef: { driver: "codex", nativeId: id }, ...extra }));
}
function session(parent) {
  const id = randomUUID();
  const source = parent ? JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: parent } } }) : "vscode";
  codex.prepare("INSERT INTO threads VALUES (?,?,?,?,1,1001)")
    .run(id, parent ? null : "T3 Code", source, join(sessions, `rollout-test-${id}.jsonl`));
  return id;
}
function remove(id) {
  codex.prepare("DELETE FROM threads WHERE id = ?").run(id);
  return { status: 0 };
}
function apply({ beforeDispatch, afterDispatch, execute = remove, args = ["--apply", "--restart-desktop"] } = {}) {
  return main(args, action => action({
    visible(ids) {
      beforeDispatch?.();
      return ids.filter(id => t3.prepare("SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id=? AND deleted_at IS NULL").get(id));
    },
    call(tag, { threadId, type }) {
      assert.equal(tag, "orchestration.dispatchCommand");
      assert.equal(type, "thread.delete");
      calls.push(threadId);
      t3.prepare("UPDATE orchestration_v2_projection_threads SET deleted_at='now' WHERE thread_id=?").run(threadId);
      afterDispatch?.();
      return { sequence: 1 };
    },
  }), (name, args) => {
    assert.equal(name, "codex");
    calls.push(args[2]);
    return execute(args[2]);
  }, async () => { restarts++; return "restarted."; });
}
const journals = () => readdirSync(userdata).filter(name => name.endsWith(".json"));

test("only explicitly settled, unsnoozed, inactive threads qualify", async () => {
  thread("ok");
  thread("pinned", { pinnedAt: old });
  thread("unknown-pin", { pinnedAt: undefined });
  thread("unsettled", { settledOverride: null });
  thread("active", { settledOverride: "active" });
  thread("conflict", { unsettledAt: old });
  thread("missing", { settledAt: null });
  thread("recent", {}, new Date().toISOString());
  thread("ancestor");
  thread("parent", { lineage: { parentThreadId: "ancestor" } });
  thread("snoozed", { snoozedUntil: "2099-01-01", lineage: { parentThreadId: "parent" } });
  thread("partial", { snoozedAt: old });
  thread("unknown", { snoozedUntil: undefined });
  for (const status of ["running", "waiting", "queued", "unknown-state"]) {
    thread(status);
    t3.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?,?)").run(status, status);
  }
  await apply({ args: [] });
  assert.deepEqual(calls, []);
  await apply();
  assert.deepEqual(calls, ["ok"]);
});

test("rechecks snooze and settlement at dispatch and skips a no-op restart", async () => {
  thread("a");
  thread("b");
  ref("a", session());
  await apply({ beforeDispatch() {
    thread("a", { snoozedUntil: "2099-01-01" });
    thread("b", { settledOverride: null });
  } });
  assert.deepEqual(calls, []);
  assert.deepEqual(journals(), []);
  assert.equal(restarts, 0);
});

test("preserves shared sessions, descendants of survivors and unrelated UUIDs", async () => {
  thread("old");
  thread("kept", { snoozedAt: old });
  const shared = session(), child = session(shared), unrelated = session(), own = session(), sub = session(own);
  ref("kept", shared);
  ref("old", shared);
  ref("old", child);
  ref("old", own, { appThreadId: unrelated });
  await apply();
  assert.deepEqual(calls, ["old", own, sub]);
  assert.equal(restarts, 1);
  assert.deepEqual(journals(), []);
});

test("a one-millisecond change stops a retry and subsequent recovery", async () => {
  thread("old");
  const id = session();
  ref("old", id);
  await assert.rejects(apply({ execute() {
    codex.exec("UPDATE threads SET updated_at_ms=1002");
    return { status: 1, stderr: "busy" };
  } }), /remaining items/);
  assert.equal(journals().length, 1);
  await apply();
  assert.deepEqual(calls, ["old", id]);
});

test("a lost T3 reply can be recovered without another thread deletion", async () => {
  thread("old");
  const id = session();
  ref("old", id);
  await assert.rejects(apply({ afterDispatch() { throw new Error("lost reply"); } }), /lost reply/);
  assert.equal(journals().length, 1);
  await apply();
  assert.deepEqual(calls, ["old", id]);
  assert.deepEqual(journals(), []);
});

test("recovery respects a newly protected session", async () => {
  thread("old");
  const id = session();
  ref("old", id);
  await assert.rejects(apply({ afterDispatch() { throw new Error("lost reply"); } }));
  thread("new", { settledOverride: null });
  ref("new", id);
  await apply();
  assert.deepEqual(calls, ["old"]);
});

test("prunes only stale local sidebar rows and keeps rollouts", async () => {
  thread("old");
  const stale = randomUUID(), live = randomUUID();
  ref("old", stale);
  ref("old", live);
  writeFileSync(join(sessions, `rollout-test-${live}.jsonl`), "");
  const insert = catalog.prepare("INSERT INTO local_thread_catalog VALUES (?,?,?,?)");
  insert.run(stale, "local", "vscode", 0);
  insert.run(stale, "remote", "vscode", 0);
  insert.run(live, "local", "vscode", 0);
  insert.run(randomUUID(), "local", "vscode", 0);
  await apply();
  assert.equal(catalog.prepare("SELECT COUNT(*) AS n FROM local_thread_catalog").get().n, 3);
  assert.ok(!catalog.prepare("SELECT 1 FROM local_thread_catalog WHERE thread_id=? AND host_id='local'").get(stale));
  assert.deepEqual(readdirSync(sidebar), ["codex.db"]);
});

test("retries a failed descendant after the parent is gone", async () => {
  thread("old");
  const parent = session(), child = session(parent);
  ref("old", parent);
  await assert.rejects(apply({ execute(id) {
    return id === child ? { status: 1, stderr: "CLI unavailable" } : remove(id);
  } }), /remaining items/);
  assert.equal(journals().length, 1);
  await apply();
  assert.deepEqual(calls, ["old", parent, child, child, child]);
  assert.deepEqual(journals(), []);
});

test("supports second-resolution Codex databases and legacy resume cursors", async () => {
  thread("old");
  const id = session();
  const messageId = session();
  codex.exec("ALTER TABLE threads DROP COLUMN updated_at_ms");
  t3.exec("CREATE TABLE provider_session_runtime(thread_id, provider_name, resume_cursor_json)");
  t3.prepare("INSERT INTO provider_session_runtime VALUES ('old','codex',?)")
    .run(JSON.stringify({ threadId: id, messageId }));
  await apply();
  assert.deepEqual(calls, ["old", id]);
});

test("a new active run on a child protects its parent at dispatch", async () => {
  thread("a");
  thread("b", { lineage: { parentThreadId: "a" } });
  await apply({ beforeDispatch() {
    t3.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('b', 'starting')");
  } });
  assert.deepEqual(calls, []);
});

test("pinning a child before dispatch protects its ancestors and shared Codex sessions", async () => {
  thread("parent");
  thread("child", { lineage: { parentThreadId: "parent" } });
  thread("other");
  const shared = session();
  ref("child", shared);
  ref("other", shared);
  await apply({ beforeDispatch() {
    thread("child", { lineage: { parentThreadId: "parent" }, pinnedAt: old });
  } });
  assert.deepEqual(calls, ["other"]);
  assert.ok(codex.prepare("SELECT 1 FROM threads WHERE id=?").get(shared));
  assert.deepEqual(journals(), []);
});
