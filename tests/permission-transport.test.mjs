import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { WebSocket } from "ws";
import { Store } from "../server/store.mjs";
const until = async (fn) => {
  for (let i = 0; i < 200; i++) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await new Promise((r) => setTimeout(r, 30));
  }
  throw Error("Fixture timeout");
};
test("new tasks default full access; stopped turns may change permissions without losing conversation ownership", async () => {
  const root = await mkdtemp(join(tmpdir(), "brain-permissions-")),
    probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const origin = "http://127.0.0.1:" + port,
    runner = randomUUID(),
    token = "fixture-permissions";
  const store = new Store(join(root, "hub.sqlite"));
  store.set("runner:" + runner, {
    owner: "local-owner",
    hash: createHash("sha256").update(token).digest("hex"),
  });
  const hub = spawn(process.execPath, [resolve("server/hub.mjs")], {
    env: {
      ...process.env,
      WORKSPACE_PORT: String(port),
      WORKSPACE_STATE: root,
      WORKSPACE_PASSWORD: "fixture",
    },
    stdio: "ignore",
  });
  let ws, cookie;
  const messages = [];
  const api = (path, data) =>
    fetch(origin + "/api/" + path, {
      method: "POST",
      headers: { cookie: cookie || "", "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
  try {
    await until(async () => (await fetch(origin)).ok);
    cookie = (await api("login", { password: "fixture" })).headers
      .get("set-cookie")
      .split(";")[0];
    ws = new WebSocket(origin.replace("http", "ws") + "/runner");
    ws.on("message", (b) => messages.push(JSON.parse(b)));
    await new Promise((r) => ws.once("open", r));
    ws.send(
      JSON.stringify({
        type: "hello",
        id: runner,
        name: "Fixture",
        token,
        providers: [{ id: "codex" }, { id: "claude", contextImport: true }],
        projects: [],
      }),
    );
    await until(() => messages.some((m) => m.type === "paired"));
    const task = {
      id: randomUUID(),
      runner,
      provider: "codex",
      prompt: "Fixture",
    };
    assert.equal((await api("tasks", task)).status, 202);
    const dispatched = await until(() =>
      messages.find((m) => m.type === "task" && m.task.id === task.id),
    );
    assert.equal(dispatched.task.mode, "full-access");
    const next = {
      ...task,
      id: randomUUID(),
      previous: task.id,
      mode: "read-only",
    };
    assert.equal((await api("tasks", next)).status, 409);
    const contextImport = {
      id: randomUUID(),
      previous: task.id,
      provider: "claude",
      contextImport: true,
      deploy: true,
      prompt: "Caller-supplied instruction must be ignored",
    };
    assert.equal((await api("tasks", contextImport)).status, 409);
    ws.send(
      JSON.stringify({
        type: "events",
        rows: [
          {
            seq: 1,
            taskId: task.id,
            event: {
              type: "status",
              status: "completed",
              nativeId: "fixture-native",
            },
          },
        ],
      }),
    );
    await until(() => store.task(task.id)?.status === "completed");
    assert.equal((await api("tasks", next)).status, 202);
    const continuation = await until(() =>
      messages.find((m) => m.type === "task" && m.task.id === next.id),
    );
    assert.equal(continuation.task.mode, "read-only");
    assert.equal(continuation.task.previous, task.id);
    assert.equal(store.task(next.id).owner, store.task(task.id).owner);
    assert.equal(
      (await api("tasks", { ...task, id: randomUUID(), mode: "invented-mode" }))
        .status,
      400,
    );
    ws.send(JSON.stringify({
      type: "receipt", id: next.id, status: "completed",
    }));
    await until(() => store.task(next.id)?.status === "completed");
    contextImport.previous = next.id;
    assert.equal((await api("tasks", contextImport)).status, 202);
    assert.equal((await api("tasks", contextImport)).status, 200);
    const imported = await until(() =>
      messages.find((m) => m.type === "task" && m.task.id === contextImport.id),
    );
    assert.equal(imported.task.contextImport, true);
    assert.equal(imported.task.provider, "claude");
    assert.equal(imported.task.deploy, false);
    assert.equal(imported.task.prompt, "Import conversation context");
    assert.equal(imported.task.mode, "read-only");
    assert.equal(store.head(task.id), contextImport.id);
    assert.equal(store.task(task.id).provider, "codex");
  } finally {
    ws?.terminate();
    if (hub.exitCode === null) {
      hub.kill("SIGTERM");
      await new Promise((r) => hub.once("exit", r));
    }
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
