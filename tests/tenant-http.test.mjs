import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { Store } from "../server/store.mjs";
const hash = (s) => createHash("sha256").update(s).digest("hex");
test("HTTP ownership isolates task history, checkpoints, approvals, files and runner control", async () => {
  const root = await mkdtemp(join(tmpdir(), "brain-tenant-")),
    probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const origin = "http://127.0.0.1:" + port,
    hub = spawn(process.execPath, [resolve("server/hub.mjs")], {
      env: {
        ...process.env,
        WORKSPACE_STATE: root,
        WORKSPACE_PORT: String(port),
        WORKSPACE_PASSWORD: "fixture",
      },
      stdio: "ignore",
    });
  let store;
  try {
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(origin)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 30));
    }
    const shell = await fetch(origin);
    assert.equal(shell.headers.get("cache-control"), "no-store");
    const appPath = (await shell.text()).match(/src="([^"]+app.js)"/)[1];
    assert.match(appPath, /^\/assets\/[a-f0-9]{64}\/app.js$/);
    const asset = await fetch(origin + appPath);
    assert.equal(asset.status, 200);
    assert.equal(
      asset.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    assert.equal(
      (await fetch(origin + "/app.js")).headers.get("cache-control"),
      "no-store",
    );
    store = new Store(join(root, "hub.sqlite"));
    for (const owner of ["owner-a", "owner-b"])
      store.set("session:" + hash(owner), {
        owner,
        auditId: randomUUID(),
        scope: "v2:" + hash(origin + ":password"),
        expires: Date.now() + 60000,
      });
    const api = (owner, path, data) =>
      fetch(origin + "/api/" + path, {
        method: data ? "POST" : "GET",
        headers: {
          cookie: "workspace_session=" + owner,
          "Content-Type": "application/json",
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
    store.set("runners", [
      {
        id: "runner-a",
        owner: "owner-a",
        name: "Independent runner",
        inventory: {
          providers: {
            codex: { account: { email: "private-owner@example.test" } },
          },
        },
      },
    ]);
    assert.equal(
      (await (await api("owner-b", "state")).json()).runners.length,
      0,
    );
    assert.equal(
      (
        await api("owner-b", "control", {
          runner: "runner-a",
          action: "profile",
          args: {},
        })
      ).status,
      400,
    );
    assert.equal(
      (await (await api("owner-a", "state")).json()).runners[0].inventory
        .providers.codex.account.email,
      "private-owner@example.test",
    );
    assert.equal(
      (await api("owner-b", "provider-settings?runner=runner-a")).status,
      404,
    );
    assert.equal(
      (
        await api("owner-b", "provider-settings", {
          runner: "runner-a",
          policy: { enabled: true },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await api("owner-a", "provider-settings", {
          runner: "runner-a",
          policy: { enabled: true, order: ["codex", "codex", "claude"] },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await api("owner-a", "provider-settings", {
          runner: "runner-a",
          policy: { enabled: true, order: ["codex", "claude", "antigravity"] },
        })
      ).status,
      200,
    );
    assert.equal(
      (await (await api("owner-a", "provider-settings?runner=runner-a")).json())
        .policy.enabled,
      true,
    );
    assert.equal(
      (await (await api("owner-b", "state")).json()).runners.length,
      0,
    );
    const id = randomUUID(),
      approvalId = randomUUID(),
      fileId = randomUUID();
    store.add({
      id,
      owner: "owner-a",
      runner: "runner-a",
      provider: "codex",
      prompt: "PRIVATE_TASK",
      mode: "read-only",
    });
    store.set("checkpoint:" + id, { summary: "PRIVATE_CHECKPOINT" });
    store.set("approval:" + approvalId, {
      taskId: id,
      status: "pending",
      expires: Date.now() + 60000,
    });
    const uploaded = await fetch(
      origin + "/api/files?id=" + fileId + "&name=fixture.txt",
      {
        method: "POST",
        headers: { cookie: "workspace_session=owner-a" },
        body: "PRIVATE_FILE",
      },
    );
    assert.equal(uploaded.status, 201);
    assert.equal((await api("owner-b", "task?id=" + id)).status, 404);
    assert.equal(
      (await api("owner-b", "task-events?id=" + id + "&before=1000")).status,
      404,
    );
    assert.equal(
      (await api("owner-b", "approval", { id: approvalId, allow: true }))
        .status,
      404,
    );
    assert.equal(store.get("approval:" + approvalId).status, "pending");
    assert.equal(
      (
        await api("owner-b", "control", {
          runner: "runner-a",
          action: "workspaces",
        })
      ).status,
      400,
    );
    const otherFiles = await api("owner-b", "files/" + fileId);
    assert.notEqual(otherFiles.status, 200);
    assert.ok(!(await otherFiles.text()).includes("PRIVATE_FILE"));
    assert.deepEqual((await (await api("owner-b", "state")).json()).tasks, []);
    const own = await (await api("owner-a", "task?id=" + id)).json();
    assert.equal(own.head, id);
    const next = randomUUID();
    store.add({
      id: next,
      previous: id,
      owner: "owner-a",
      runner: "runner-a",
      provider: "codex",
      prompt: "Next",
      mode: "read-only",
    });
    assert.equal(
      (await (await api("owner-a", "task?id=" + id)).json()).head,
      next,
    );
    assert.equal(own.task.prompt, "PRIVATE_TASK");
    assert.equal(own.checkpoint.summary, "PRIVATE_CHECKPOINT");
    const download = await api("owner-a", "files/" + fileId + "?download=1");
    assert.equal(await download.text(), "PRIVATE_FILE");
    assert.match(download.headers.get("content-disposition"), /^attachment/);
    assert.equal(download.headers.get("x-content-type-options"), "nosniff");
    assert.equal(
      (await api("owner-a", "approval", { id: approvalId, allow: true }))
        .status,
      200,
    );
    assert.equal(
      (await api("owner-a", "approval", { id: approvalId, allow: false }))
        .status,
      400,
    );
  } finally {
    store?.close();
    hub.kill("SIGTERM");
    await new Promise((r) => hub.once("exit", r));
    await rm(root, { recursive: true, force: true });
  }
});
