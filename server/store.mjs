import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync, lstatSync } from "node:fs";
import { dirname } from "node:path";

export class Store {
  constructor(path) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      try {
        if (lstatSync(path).isSymbolicLink())
          throw Error("State database cannot be a symlink");
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL, nativeId TEXT, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,taskId TEXT NOT NULL,event TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_task_seq ON events(taskId,seq);
      CREATE TABLE IF NOT EXISTS heads(root TEXT PRIMARY KEY,head TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS received(runner TEXT NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(runner,seq));`);
  }
  get(key) {
    const row = this.db.prepare("SELECT value FROM kv WHERE key=?").get(key);
    return row ? JSON.parse(row.value) : null;
  }
  deployment(root, value) {
    this.db
      .prepare(
        "INSERT INTO kv VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE COALESCE(json_extract(kv.value,'$.updated'),0)<=COALESCE(json_extract(excluded.value,'$.updated'),0)",
      )
      .run("deployment:" + root, JSON.stringify(value));
    return this.get("deployment:" + root);
  }
  take(key) {
    const row = this.db
      .prepare("DELETE FROM kv WHERE key=? RETURNING value")
      .get(key);
    return row ? JSON.parse(row.value) : null;
  }
  pruneExpired(prefix, now = Date.now()) {
    this.db
      .prepare(
        "DELETE FROM kv WHERE key LIKE ? AND json_extract(value,'$.expires') < ?",
      )
      .run(prefix + ":%", now);
  }
  claim(key, value) {
    return (
      this.db
        .prepare("INSERT INTO kv VALUES(?,?) ON CONFLICT DO NOTHING")
        .run(key, JSON.stringify(value)).changes > 0
    );
  }
  entries(prefix) {
    return this.db
      .prepare("SELECT key,value FROM kv WHERE key LIKE ?")
      .all(prefix + ":%")
      .map((r) => ({ key: r.key, value: JSON.parse(r.value) }));
  }
  patchTask(id, patch) {
    const current = this.task(id);
    if (!current) throw Error("Task missing");
    const { status, nativeId, created, ...payload } = current;
    this.db
      .prepare("UPDATE tasks SET payload=? WHERE id=?")
      .run(JSON.stringify({ ...payload, ...patch }), id);
  }
  decide(key, decision) {
    return (
      this.db
        .prepare(
          "UPDATE kv SET value=json_set(value,'$.status','answered','$.decision',json(?)) WHERE key=? AND json_extract(value,'$.status')='pending'",
        )
        .run(JSON.stringify(decision), key).changes > 0
    );
  }
  set(key, value) {
    this.db
      .prepare(
        "INSERT INTO kv VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(key, JSON.stringify(value));
  }
  task(id) {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id=?").get(id);
    return row
      ? {
          ...JSON.parse(row.payload),
          status: row.status,
          nativeId: row.nativeId,
          created: row.created,
        }
      : null;
  }
  tasks() {
    return this.db
      .prepare(
        "SELECT id FROM tasks WHERE status IN ('queued','running','waiting-approval') OR id IN (SELECT id FROM tasks WHERE status NOT IN ('waiting-turn','removed-follow-up') ORDER BY created DESC LIMIT 200) ORDER BY created DESC",
      )
      .all()
      .map((row) => this.task(row.id));
  }
  activeTasks() {
    return this.db
      .prepare(
        "SELECT id FROM tasks WHERE status IN ('queued','running','waiting-approval')",
      )
      .all()
      .map((row) => this.task(row.id));
  }
  history(id) {
    const chain = [],
      seen = new Set();
    let current = this.task(id);
    while (current) {
      if (seen.has(current.id) || chain.length >= 1000)
        throw Error("Task history is invalid or too long");
      seen.add(current.id);
      chain.unshift(current);
      current = current.previous ? this.task(current.previous) : null;
    }
    return chain;
  }
  head(root) {
    const saved = this.db
      .prepare("SELECT head FROM heads WHERE root=?")
      .get(root);
    if (saved) return saved.head;
    // Reconstruct the head for preview databases created before task handoff.
    let id = root,
      child;
    const seen = new Set();
    while (
      (child = this.db
        .prepare(
          "SELECT id FROM tasks WHERE status NOT IN ('waiting-turn','removed-follow-up') AND json_extract(payload,'$.previous')=? ORDER BY created DESC LIMIT 1",
        )
        .get(id))
    ) {
      if (seen.has(id)) throw Error("Invalid task lineage");
      seen.add(id);
      id = child.id;
    }
    return id;
  }
  followUps() {
    return this.db
      .prepare(
        "SELECT id FROM tasks WHERE status='waiting-turn' ORDER BY rowid",
      )
      .all()
      .map(({ id }) => this.task(id));
  }
  removeFollowUp(id) {
    return (
      this.db
        .prepare(
          "UPDATE tasks SET status='removed-follow-up' WHERE id=? AND status='waiting-turn'",
        )
        .run(id).changes > 0
    );
  }
  startFollowUp(id, previous) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const task = this.task(id);
      if (
        task?.status !== "waiting-turn" ||
        previous.id !== this.head(task.conversationId) ||
        !["completed", "failed", "cancelled"].includes(
          this.task(previous.id)?.status,
        )
      ) {
        this.db.exec("COMMIT");
        return null;
      }
      this.patchTask(id, { previous: previous.id });
      this.status(id, "queued");
      this.setHead(task.conversationId, id);
      this.db.exec("COMMIT");
      return this.task(id);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  setHead(root, id) {
    this.db
      .prepare(
        "INSERT INTO heads VALUES(?,?) ON CONFLICT(root) DO UPDATE SET head=excluded.head",
      )
      .run(root, id);
  }
  add(task, { followUp = false } = {}) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.task(task.id)) {
        this.db.exec("COMMIT");
        return false;
      }
      const prior = task.previous ? this.history(task.previous) : [];
      if (task.previous && !prior.length)
        throw Error("Previous task is missing");
      const root = prior[0]?.id || task.id;
      if (task.previous && this.head(root) !== task.previous)
        throw Error(
          "Task changed in another client. Refresh before continuing.",
        );
      const value = {
        ...task,
        conversationId: root,
        ...(followUp ? { queuedAfter: task.previous } : {}),
      };
      this.db
        .prepare("INSERT INTO tasks VALUES(?,?,?,NULL,?)")
        .run(
          task.id,
          JSON.stringify(value),
          followUp ? "waiting-turn" : "queued",
          Date.now(),
        );
      if (!followUp) this.setHead(root, task.id);
      this.db.exec("COMMIT");
      return true;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  status(id, status, nativeId = null) {
    this.db
      .prepare(
        "UPDATE tasks SET status=?,nativeId=COALESCE(?,nativeId) WHERE id=?",
      )
      .run(status, nativeId, id);
  }
  event(id, event) {
    const row = this.db
      .prepare("INSERT INTO events(taskId,event) VALUES(?,?) RETURNING seq")
      .get(id, JSON.stringify(event));
    return { seq: row.seq, taskId: id, event };
  }
  events(after = 0) {
    return this.db
      .prepare(
        "SELECT seq,taskId,event FROM events WHERE seq>? ORDER BY seq LIMIT 1000",
      )
      .all(after)
      .map((row) => ({ ...row, event: JSON.parse(row.event) }));
  }
  taskEvents(id) {
    return this.db
      .prepare(
        "SELECT seq,taskId,event FROM (SELECT seq,taskId,event FROM events WHERE taskId=? ORDER BY seq DESC LIMIT 10000) ORDER BY seq",
      )
      .all(id)
      .map((row) => ({ ...row, event: JSON.parse(row.event) }));
  }
  taskEventCount(id) {
    return this.db
      .prepare("SELECT count(*) AS n FROM events WHERE taskId=?")
      .get(id).n;
  }
  earlierEvents(id, before, limit = 50) {
    return this.db
      .prepare(
        "SELECT seq,taskId,event FROM events WHERE taskId=? AND seq<? ORDER BY seq DESC LIMIT ?",
      )
      .all(id, before, limit)
      .reverse()
      .map((row) => ({ ...row, event: JSON.parse(row.event) }));
  }
  receive(runner, row) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const fresh =
        this.db
          .prepare("INSERT INTO received VALUES(?,?) ON CONFLICT DO NOTHING")
          .run(runner, row.seq).changes > 0;
      if (fresh) {
        this.event(row.taskId, row.event);
        if (row.event.type === "status")
          this.status(row.taskId, row.event.status, row.event.nativeId);
      }
      this.db.exec("COMMIT");
      return fresh;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  interrupt() {
    const rows = this.db
      .prepare("SELECT id FROM tasks WHERE status IN ('queued','running')")
      .all();
    for (const { id } of rows) {
      this.status(id, "uncertain");
      this.event(id, {
        type: "status",
        status: "uncertain",
        message: "Runner restarted. This task was not replayed.",
      });
    }
  }
  close() {
    this.db.close();
  }
}
