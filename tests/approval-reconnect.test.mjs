import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
async function until(fn) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Error("Approval fixture timed out");
}
test("a decision made while the coordinator is offline is replayed after pairing and consumed exactly once", async () => {
  const root = await mkdtemp(join(tmpdir(), "brain-approval-reconnect-")),
    bin = join(root, "bin"),
    children = [];
  await mkdir(bin);
  const fake = `import{createInterface}from'node:readline';if(process.argv.includes('--version')){console.log('fixture');process.exit(0);}for await(const line of createInterface({input:process.stdin})){const r=JSON.parse(line),send=x=>console.log(JSON.stringify(x));if(r.method==='initialize')send({id:r.id,result:{}});else if(r.method==='thread/start')send({id:r.id,result:{thread:{id:'approval-native'}}});else if(r.method==='turn/start'){send({id:r.id,result:{turn:{id:'turn'}}});send({id:99,method:'mcpServer/elicitation/request',params:{threadId:'approval-native',serverName:'brain',mode:'form',message:'Allow task_context?',requestedSchema:{type:'object',properties:{}}}});}else if(r.id===99){if(r.result?.action!=='accept')process.exit(2);send({method:'item/completed',params:{threadId:'approval-native',item:{id:'answer',type:'agentMessage',text:'DECISION_APPLIED_ONCE'}}});send({method:'turn/completed',params:{threadId:'approval-native',turn:{status:'completed'}}});}}`;
  await writeFile(join(bin, "fake.mjs"), fake);
  await writeFile(
    join(bin, "codex"),
    `#!/bin/sh\nexec '${process.execPath}' '${join(bin, "fake.mjs")}' "$@"\n`,
    { mode: 0o700 },
  );
  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const origin = "http://127.0.0.1:" + port;
  const env = {
    ...process.env,
    WORKSPACE_PORT: String(port),
    WORKSPACE_STATE: join(root, "hub"),
    WORKSPACE_PASSWORD: "fixture",
    PATH: bin + ":" + process.env.PATH,
  };
  const start = (file, args = []) => {
    const child = spawn(process.execPath, [resolve(file), ...args], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    children.push(child);
    child.stdout.setEncoding("utf8");
    return child;
  };
  const hub = start("server/hub.mjs");
  let runner,
    cookie = "",
    code = "";
  const args = [
    "--hub",
    origin,
    "--workspace",
    root,
    "--state",
    join(root, "runner"),
  ];
  const api = async (path, data) =>
    fetch(origin + "/api/" + path, {
      method: data ? "POST" : "GET",
      headers: { cookie, "Content-Type": "application/json" },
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
    const login = await api("login", { password: "fixture" });
    cookie = login.headers.get("set-cookie").split(";")[0];
    runner = start("server/runner.mjs", args);
    runner.stdout.on(
      "data",
      (text) => (code = text.match(/enter ([A-F0-9]{12})/)?.[1] || code),
    );
    await until(() => code);
    assert.equal((await api("pair", { code })).status, 200);
    const connected = await until(async () => {
        const s = await (await api("state")).json();
        return s.runners.find((r) => r.online);
      }),
      id = randomUUID();
    assert.equal(
      (
        await api("tasks", {
          id,
          runner: connected.id,
          provider: "codex",
          mode: "read-only",
          prompt: "fixture",
        })
      ).status,
      202,
    );
    const approval = await until(async () => {
      const d = await (await api("task?id=" + id)).json();
      return d.approvals?.[0];
    });
    runner.kill("SIGTERM");
    await new Promise((r) => runner.once("exit", r));
    await until(async () => {
      const s = await (await api("state")).json();
      return s.runners.every((r) => !r.online);
    });
    assert.equal(
      (await api("approval", { id: approval.id, allow: true, input: {} }))
        .status,
      200,
    );
    runner = start("server/runner.mjs", args);
    const done = await until(async () => {
      const d = await (await api("task?id=" + id)).json();
      return d.task.status === "completed" ? d : null;
    });
    assert.equal(
      done.events.filter(
        (r) =>
          r.event.type === "message" &&
          r.event.text === "DECISION_APPLIED_ONCE",
      ).length,
      1,
    );
    assert.equal(
      (await api("approval", { id: approval.id, allow: true })).status,
      400,
    );
  } finally {
    for (const child of children)
      if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.all(
      children
        .filter((c) => c.exitCode === null)
        .map((c) => new Promise((r) => c.once("exit", r))),
    );
    await rm(root, { recursive: true, force: true });
  }
});
