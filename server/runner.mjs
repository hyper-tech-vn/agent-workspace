import WebSocket from "ws";
import { homedir } from "node:os";
import { join, resolve, basename } from "node:path";
import { realpath } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Store } from "./store.mjs";
import { providers, runNative } from "./providers.mjs";
import { prepareTurn } from "./task-context.mjs";
import { acquireRunnerLock } from "./runner-lock.mjs";

process.umask(0o077);
const args = process.argv.slice(2),
  arg = (name, fallback) => {
    const i = args.indexOf(name);
    return i < 0 ? fallback : args[i + 1];
  };
const hub = new URL(arg("--hub", "http://127.0.0.1:4400"));
if (
  hub.protocol !== "https:" &&
  !(
    ["localhost", "127.0.0.1", "[::1]"].includes(hub.hostname) &&
    hub.protocol === "http:"
  )
)
  throw Error("Remote runners require HTTPS");
if (hub.username || hub.password || hub.search || hub.hash)
  throw Error("Hub URL must not contain credentials");
const cwd = await realpath(resolve(arg("--workspace", process.cwd())));
const scope = createHash("sha256")
  .update(hub.origin + "\n" + cwd)
  .digest("hex")
  .slice(0, 24);
const store = new Store(
  join(
    resolve(
      arg("--state", join(homedir(), ".agent-workspace", "runners", scope)),
    ),
    "runner.sqlite",
  ),
);
const releaseLock = acquireRunnerLock(
  resolve(
    arg("--state", join(homedir(), ".agent-workspace", "runners", scope)),
  ),
);
process.once("exit", releaseLock);
const binding = store.get("binding");
if (binding && (binding.cwd !== cwd || binding.hub !== hub.origin))
  throw Error(
    "Runner state belongs to another workspace or hub. Use a separate --state directory.",
  );
store.set("binding", { cwd, hub: hub.origin });
const identity = store.get("identity") || {
  id: randomUUID(),
  name: arg("--name", basename(cwd)),
};
store.set("identity", identity);
const credentialKey = "hub:" + hub.origin;
const available = Object.entries(providers)
  .filter(
    ([, p]) =>
      spawnSync(p.command, ["--version"], { stdio: "ignore", timeout: 5000 })
        .status === 0,
  )
  .map(([id, p]) => ({ id, name: p.name, ...p.capabilities }));
store.interrupt();
let socket,
  stopped = false,
  failures = 0,
  retry,
  acked = 0,
  pumping = false;
const active = new Map();
const send = (value) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
};
function pump() {
  if (pumping || !socket?.paired) return;
  pumping = true;
  const rows = [];
  let bytes = 0;
  for (const row of store.events(acked)) {
    const size = Buffer.byteLength(JSON.stringify(row));
    if (rows.length && bytes + size > 512 * 1024) break;
    rows.push(row);
    bytes += size;
  }
  if (rows.length) send({ type: "events", rows });
  pumping = false;
}
function execute(task) {
  if (
    !task ||
    typeof task.id !== "string" ||
    typeof task.prompt !== "string" ||
    task.prompt.length > 100000 ||
    !available.some((p) => p.id === task.provider)
  )
    return;
  if (!["read-only", "workspace-write"].includes(task.mode)) return;
  const old = store.task(task.id);
  if (old) {
    send({
      type: "receipt",
      id: task.id,
      status: old.status,
      nativeId: old.nativeId,
    });
    pump();
    return;
  }
  if (active.size >= 4) {
    send({
      type: "rejected",
      id: task.id,
      reason: "Runner has four active tasks",
    });
    return;
  }
  if (
    (task.mode === "workspace-write" && active.size) ||
    [...active.values()].some((run) => run.mode === "workspace-write")
  ) {
    send({
      type: "rejected",
      id: task.id,
      reason:
        "This worktree already has an active run. Use a separate worktree for parallel edits.",
    });
    return;
  }
  if (task.previous) {
    const previous = store.task(task.previous);
    if (
      !previous ||
      previous.mode !== task.mode ||
      !["completed", "failed", "cancelled"].includes(previous.status)
    ) {
      send({
        type: "rejected",
        id: task.id,
        reason: "Previous run is unfinished or uses different permissions",
      });
      return;
    }
  }
  try {
    store.add(task);
  } catch (error) {
    send({ type: "rejected", id: task.id, reason: error.message });
    return;
  }
  store.status(task.id, "running");
  const emit = (event) => {
    if (typeof event.text === "string" && event.text.length > 200000)
      event = {
        ...event,
        text:
          event.text.slice(0, 200000) +
          "\n[Display truncated. See native history.]",
      };
    store.event(task.id, event);
    if (event.type === "status")
      store.status(task.id, event.status, event.nativeId);
    if (event.type === "native" && event.id)
      store.status(task.id, "running", event.id);
    pump();
  };
  emit({ type: "status", status: "running", nativeId: task.nativeId || null });
  send({ type: "receipt", id: task.id, status: "running" });
  let cancelled = false;
  active.set(task.id, {
    mode: task.mode,
    stop() {
      cancelled = true;
    },
  });
  void (async () => {
    try {
      const prepared = await prepareTurn(store, task, cwd);
      store.set("context:" + task.id, prepared.context);
      if (cancelled) {
        emit({ type: "status", status: "cancelled" });
        return;
      }
      store.status(task.id, "running", prepared.nativeId);
      if (task.previous)
        emit({
          type: "handoff",
          from: store.task(task.previous).provider,
          to: task.provider,
          resumed: Boolean(prepared.nativeId),
          transferredTurns: prepared.context.history.length,
        });
      const run = runNative(
        { ...task, nativeId: prepared.nativeId, prompt: prepared.prompt },
        cwd,
        emit,
      );
      active.set(task.id, { ...run, mode: task.mode });
      await run.done;
    } catch (error) {
      emit({ type: "error", text: error.message });
      emit({ type: "status", status: "failed" });
    } finally {
      active.delete(task.id);
    }
  })();
}
function connect() {
  const url = new URL("/runner", hub);
  url.protocol = hub.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(url, { maxPayload: 2 * 1024 * 1024 });
  socket.on("open", () =>
    send({
      type: "hello",
      id: identity.id,
      name: identity.name,
      providers: available,
      token: store.get(credentialKey)?.token,
    }),
  );
  socket.on("message", (raw) => {
    try {
      const message = JSON.parse(raw.toString());
      if (message.type === "pair")
        console.log(
          `Pair this runner: open ${hub.origin} and enter ${message.code} (expires in 5 minutes).`,
        );
      if (message.type === "paired") {
        if (message.token) store.set(credentialKey, { token: message.token });
        socket.paired = true;
        failures = 0;
        acked = message.after || 0;
        console.log(
          `Connected: ${identity.name}. Native credentials remain on this machine.`,
        );
        pump();
      }
      if (message.type === "ack") {
        acked = Math.max(acked, message.seq || 0);
        pump();
      }
      if (message.type === "task" && socket.paired) execute(message.task);
      if (message.type === "stop" && socket.paired)
        active.get(message.id)?.stop();
    } catch {
      /* Malformed hub messages cannot execute commands. */
    }
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    if (stopped) return;
    retry = setTimeout(
      connect,
      Math.min(15000, 1000 * 2 ** Math.min(failures++, 4)),
    );
  });
}
connect();
const heartbeat = setInterval(() => {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.ping();
    pump();
  }
}, 15000);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(retry);
    clearInterval(heartbeat);
    for (const run of active.values()) run.stop();
    socket?.close();
    setTimeout(() => {
      releaseLock();
      store.close();
      process.exit(0);
    }, 3500).unref();
  });
