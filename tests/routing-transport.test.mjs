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
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw Error("Fixture timeout");
};
test("quota terminal events create exactly one durable fallback across reconnect, preserving checkpoint and permissions", async () => {
  const root = await mkdtemp(join(tmpdir(), "brain-routing-transport-")),
    probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const origin = "http://127.0.0.1:" + port,
    runnerId = randomUUID(),
    token = "fixture-runner",
    owner = "local-owner";
  const store = new Store(join(root, "hub.sqlite"));
  store.set("runner:" + runnerId, {
    owner,
    hash: createHash("sha256").update(token).digest("hex"),
  });
  let hub, ws;
  const messages = [];
  const start = () => {
    hub = spawn(process.execPath, [resolve("server/hub.mjs")], {
      env: {
        ...process.env,
        WORKSPACE_PORT: String(port),
        WORKSPACE_STATE: root,
        WORKSPACE_PASSWORD: "fixture-routing",
      },
      stdio: "ignore",
    });
  };
  const waitHub = () =>
    until(async () => {
      try {
        return (await fetch(origin)).ok;
      } catch {
        return false;
      }
    });
  let cookie;
  const api = (path, data) =>
    fetch(origin + "/api/" + path, {
      method: data ? "POST" : "GET",
      headers: { cookie, "Content-Type": "application/json" },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  const connect = async () => {
    ws = new WebSocket(origin.replace("http", "ws") + "/runner");
    ws.on("message", (b) => messages.push(JSON.parse(b)));
    await new Promise((r) => ws.once("open", r));
    ws.send(
      JSON.stringify({
        type: "hello",
        id: runnerId,
        name: "Routing fixture",
        token,
        providers: [{ id: "codex" }, { id: "claude" }, { id: "antigravity" }],
        inventory: {
          providers: {
            claude: { account: { status: "signed-in" } },
            antigravity: { account: { status: "signed-out" } },
          },
        },
        projects: [],
      }),
    );
    await until(() => messages.some((m) => m.type === "paired"));
  };
  try {
    start();
    await waitHub();
    const login = await api("login", { password: "fixture-routing" });
    cookie = login.headers.get("set-cookie").split(";")[0];
    await connect();
    assert.equal(
      (
        await api("provider-settings", {
          runner: runnerId,
          policy: { enabled: true, order: ["codex", "antigravity", "claude"] },
        })
      ).status,
      200,
    );
    const task = {
      id: randomUUID(),
      runner: runnerId,
      provider: "codex",
      mode: "read-only",
      prompt: "Original goal",
    };
    assert.equal((await api("tasks", task)).status, 202);
    await until(() =>
      messages.some((m) => m.type === "task" && m.task.id === task.id),
    );
    const rows = [
      {
        seq: 1,
        taskId: task.id,
        event: {
          type: "checkpoint",
          checkpoint: {
            version: 2,
            next: ["Only pending work"],
            toolReceipts: [{ type: "artifact", id: "done" }],
          },
        },
      },
      {
        seq: 2,
        taskId: task.id,
        event: {
          type: "status",
          status: "failed",
          reason: "quota-exhausted",
          quotaConfirmed: true,
          nativeId: "codex-session",
        },
      },
    ];
    ws.send(JSON.stringify({ type: "events", rows }));
    const routed = await until(() =>
      messages.find((m) => m.type === "task" && m.task.previous === task.id),
    );
    assert.equal(routed.task.provider, "claude");
    assert.equal(routed.task.mode, "read-only");
    assert.equal(routed.task.deploy, false);
    assert.equal(routed.task.nativeId, null);
    assert.equal(
      store.get("checkpoint:" + task.id).next[0],
      "Only pending work",
    );
    ws.send(JSON.stringify({ type: "events", rows }));
    await until(() => messages.filter((m) => m.type === "ack").length >= 2);
    assert.equal(store.tasks().length, 2);
    ws.close();
    await new Promise((r) => ws.once("close", r));
    hub.kill("SIGTERM");
    await new Promise((r) => hub.once("exit", r));
    start();
    await waitHub();
    messages.length = 0;
    await connect();
    const resumed = await until(() => messages.find((m) => m.type === "task"));
    assert.equal(resumed.task.id, routed.task.id);
    assert.equal(store.tasks().length, 2);
    assert.equal(
      (await (await api("provider-settings?runner=" + runnerId)).json()).policy
        .enabled,
      true,
    );
  } finally {
    ws?.terminate();
    if (hub?.exitCode === null) {
      hub.kill("SIGTERM");
      await new Promise((r) => hub.once("exit", r));
    }
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
