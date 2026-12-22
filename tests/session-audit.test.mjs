import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "../server/store.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");

test("browser sessions expire without renewal and audit only redacted API metadata", async () => {
  const state = await mkdtemp(join(tmpdir(), "workspace-audit-"));
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((done) => probe.close(done));
  const origin = "http://127.0.0.1:" + port;
  const store = new Store(join(state, "hub.sqlite"));
  const legacyKey = "session:" + hash("legacy-fixture");
  store.set(legacyKey, {
    owner: "local-owner",
    scope: hash(origin + ":password"),
    expires: Date.now() + 365 * 86400000,
  });
  const hub = spawn(process.execPath, [resolve("server/hub.mjs")], {
    env: {
      ...process.env,
      NODE_ENV: "test",
      WORKSPACE_AUTH: "password",
      WORKSPACE_HOST: "127.0.0.1",
      WORKSPACE_ORIGIN: origin,
      WORKSPACE_PORT: String(port),
      WORKSPACE_STATE: state,
      WORKSPACE_PASSWORD: "fixture",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(hub, "exit");
  let stdout = "";
  hub.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  try {
    await once(hub.stdout, "data");
    assert.equal(store.get(legacyKey).expires, 0);
    const rejected = await fetch(origin + "/api/state", {
      headers: { cookie: "workspace_session=legacy-fixture" },
    });
    assert.equal(rejected.status, 401);
    const login = await fetch(origin + "/api/login", {
      method: "POST",
      body: JSON.stringify({ password: "fixture" }),
    });
    assert.equal(login.status, 200);
    const cookieHeader = login.headers.get("set-cookie");
    assert.match(cookieHeader, /Max-Age=86400(?:;|$)/);
    const cookie = cookieHeader.split(";")[0];
    const token = cookie.slice(cookie.indexOf("=") + 1);
    const key = "session:" + hash(token);
    const current = store.get(key);
    const auth = { headers: { cookie } };
    const result = await fetch(
      origin + "/api/state?private=private-query",
      auth,
    );
    assert.equal(result.headers.get("set-cookie"), null);
    const size = (await result.arrayBuffer()).byteLength;
    assert.equal(store.get(key).expires, current.expires);

    const stream = await fetch(origin + "/api/events", auth);
    const logout = await fetch(origin + "/api/logout", {
      ...auth,
      method: "POST",
    });
    assert.equal(logout.status, 200);
    assert.match(await stream.text(), /data: update/);
    assert.equal((await fetch(origin + "/api/state", auth)).status, 401);

    store.set(key, { ...current, expires: Date.now() - 1 });
    assert.equal((await fetch(origin + "/api/state", auth)).status, 401);
    for (let i = 0; i < 50 && !stdout.includes('"event":"logout"'); i++)
      await delay(10);
    const events = stdout
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
    assert.equal(events.filter((event) => event.event === "login").length, 1);
    assert.equal(events.filter((event) => event.event === "logout").length, 1);
    assert.equal(
      events.filter((event) => event.route === "/api/state").length,
      1,
    );
    assert.ok(events.every((event) => event.sessionId === current.auditId));
    const response = events.find((event) => event.route === "/api/state");
    assert.equal(response.status, 200);
    assert.equal(response.completed, true);
    assert.equal(response.bodyBytes, size);
    assert.ok(
      events.find((event) => event.route === "/api/events").bodyBytes > 0,
    );
    for (const secret of [
      token,
      hash(token),
      "private-query",
      "legacy-fixture",
    ])
      assert.ok(!stdout.includes(secret));
  } finally {
    hub.kill();
    await exited;
    store.close();
    await rm(state, { recursive: true, force: true });
  }
});
