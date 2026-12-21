import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await delay(50);
  }
  throw Error("Timed out waiting for fixture state");
}
test("authenticated one-use pairing, hub restart preserves FIFO follow-ups without duplicate native runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-transport-")),
    bin = join(root, "bin"),
    children = [];
  await mkdir(bin);
  const fixture = `#!/usr/bin/env node
import fs from 'node:fs';
if(process.argv.includes('--version')){console.log('fixture 1');process.exit(0);}
if(process.argv.includes('app-server'))process.exit(0);
let prompt='';for await(const chunk of process.stdin)prompt+=chunk;
const firstRun = !fs.existsSync(process.env.FIXTURE_CALLS);
fs.appendFileSync(process.env.FIXTURE_CALLS,'1\\n');
console.log(JSON.stringify({type:'thread.started',thread_id:'native-fixture'}));
if(firstRun) await new Promise(r=>setTimeout(r,6500));
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'FIXTURE_DONE'}}));
console.log(JSON.stringify({type:'turn.completed',usage:{}}));
`;
  // Explicit fixture extension ensures ESM in a temporary directory.
  await writeFile(join(bin, "fake.mjs"), fixture, { mode: 0o700 });
  await writeFile(
    join(bin, "codex"),
    `#!/bin/sh\nexec '${process.execPath}' '${join(bin, "fake.mjs")}' "$@"\n`,
    { mode: 0o700 },
  );
  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const origin = `http://127.0.0.1:${port}`,
    env = {
      ...process.env,
      WORKSPACE_PORT: String(port),
      WORKSPACE_PASSWORD: "fixture-only",
      WORKSPACE_STATE: join(root, "hub"),
      PATH: bin + ":" + process.env.PATH,
      FIXTURE_CALLS: join(root, "calls"),
    };
  const start = (file, args = []) => {
    const p = spawn(process.execPath, [resolve(file), ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(p);
    p.stdout.setEncoding("utf8");
    p.stderr.resume();
    return p;
  };
  let hub = start("server/hub.mjs");
  let runner,
    code = "",
    cookie = "";
  const api = async (path, data, headers = {}) =>
    fetch(origin + "/api/" + path, {
      method: data ? "POST" : "GET",
      headers: {
        ...(cookie ? { cookie } : {}),
        "Content-Type": "application/json",
        ...headers,
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  try {
    await until(async () => {
      try {
        return (await fetch(origin)).ok;
      } catch {
        return false;
      }
    });
    assert.equal((await api("state")).status, 401);
    const login = await api("login", { password: "fixture-only" });
    assert.equal(login.status, 200);
    cookie = login.headers.get("set-cookie").split(";")[0];
    assert.equal(
      (await api("state", null, { origin: "https://untrusted.invalid" }))
        .status,
      403,
    );
    runner = start("server/runner.mjs", [
      "--protocol",
      "print",
      "--hub",
      origin,
      "--workspace",
      root,
      "--state",
      join(root, "runner"),
    ]);
    runner.stdout.on("data", (text) => {
      code += (text.match(/enter ([A-F0-9]{12})/) || [])[1] || "";
    });
    await until(() => code.length === 12);
    assert.equal((await api("pair", { code })).status, 200);
    assert.equal((await api("pair", { code })).status, 400);
    const connected = await until(async () => {
      const s = await (await api("state")).json();
      return s.runners.find((r) => r.online);
    });
    const task = {
      id: "42eec1f6-5f24-4e19-ae0c-cb468d272e68",
      runner: connected.id,
      provider: "codex",
      mode: "read-only",
      prompt: "fixture",
    };
    assert.equal((await api("tasks", task)).status, 202);
    assert.equal((await api("tasks", task)).status, 200);
    await until(async () => {
      const d = await (await api("task?id=" + task.id)).json();
      return d.task?.status === "running";
    });
    const queued = [
      "first follow-up",
      "remove this follow-up",
      "second follow-up",
    ].map((prompt) => ({
      ...task,
      id: crypto.randomUUID(),
      prompt,
      previous: task.id,
    }));
    for (const next of queued) {
      const response = await api("tasks", next);
      assert.equal(response.status, 202);
      assert.equal((await response.json()).status, "waiting-turn");
    }
    const [first, removed, second] = queued;
    const state = await (await api("state")).json();
    assert.deepEqual(
      state.followUps.map((item) => item.id),
      queued.map((item) => item.id),
    );
    assert.equal(
      (await api("follow-ups/remove", { id: removed.id })).status,
      200,
    );
    assert.equal((await readFile(join(root, "calls"), "utf8")).trim(), "1");
    runner.kill("SIGTERM");
    await new Promise((r) => runner.once("exit", r));
    runner = start("server/runner.mjs", [
      "--protocol",
      "print",
      "--hub",
      origin,
      "--workspace",
      root,
      "--state",
      join(root, "runner"),
    ]);
    await until(async () => {
      const s = await (await api("state")).json();
      return s.runners.some((r) => r.online);
    });
    assert.notEqual(
      (await (await api("task?id=" + task.id)).json()).task.status,
      "uncertain",
    );
    hub.kill("SIGTERM");
    await new Promise((r) => hub.once("exit", r));
    hub = start("server/hub.mjs");
    await until(async () => {
      try {
        const d = await (await api("task?id=" + task.id)).json();
        return d.task?.status === "completed";
      } catch {
        return false;
      }
    });
    const completed = await until(async () => {
      const result = await (await api("task?id=" + second.id)).json();
      return result.task?.status === "completed" && result;
    });
    assert.deepEqual(
      completed.history.map(({ task }) => task.id),
      [task.id, first.id, second.id],
    );
    assert.equal(
      (await readFile(join(root, "calls"), "utf8")).trim(),
      "1\n1\n1",
    );
    assert.equal((await api("tasks", second)).status, 200);
    assert.deepEqual((await (await api("state")).json()).followUps, []);
    const detail = await (await api("task?id=" + task.id)).json();
    assert.equal(
      detail.events.filter((e) => e.event.type === "message").length,
      1,
    );
    assert.equal(detail.task.nativeId, "native-fixture");
    assert.equal(
      (await api("tasks", { ...task, prompt: "changed" })).status,
      409,
    );
    assert.equal(
      (await api("runner/revoke", { id: connected.id })).status,
      200,
    );
    await until(
      async () =>
        !(await (await api("state")).json()).runners.some((r) => r.online),
    );
  } finally {
    for (const child of children)
      if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.all(
      children.map((p) =>
        p.exitCode !== null
          ? Promise.resolve()
          : new Promise((r) => {
              p.once("exit", r);
              setTimeout(() => {
                p.kill("SIGKILL");
                r();
              }, 4000).unref();
            }),
      ),
    );
    await rm(root, { recursive: true, force: true });
  }
});
