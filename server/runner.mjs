import { editableMode, permissionModes } from "./permissions.mjs";
import WebSocket from "ws";
import { homedir, hostname } from "node:os";
import { join, resolve, basename, dirname } from "node:path";
import {
  realpath,
  readFile,
  writeFile,
  mkdir,
  chmod,
  rename,
} from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { spawnSync, spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Store } from "./store.mjs";
import { providers } from "./providers.mjs";
import { ProfileSync, closeProfileReaders } from "./provider-profile.mjs";
import { sharedSkills } from "./shared-skills.mjs";
import { deploymentRequested } from "./deployment-intent.mjs";
import { acquireRunnerLock } from "./runner-lock.mjs";
import { runnerAction } from "./runner-api.mjs";
import { Projects } from "./projects.mjs";
import { loadConnections, mergeConnections } from "./connections.mjs";
process.umask(0o077);
const exec = promisify(execFile),
  args = process.argv.slice(2),
  arg = (name, fallback) => {
    const i = args.indexOf(name);
    return i < 0 ? fallback : args[i + 1];
  };
const hub = new URL(arg("--hub", "http://127.0.0.1:4400"));
if (
  hub.username ||
  hub.password ||
  hub.search ||
  hub.hash ||
  (hub.protocol !== "https:" &&
    !(
      hub.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(hub.hostname)
    ))
)
  throw Error("Remote runners require credential-free HTTPS URLs");
const cwd = await realpath(resolve(arg("--workspace", process.cwd()))),
  scope = createHash("sha256")
    .update(hub.origin + "\n" + cwd)
    .digest("hex")
    .slice(0, 24),
  state = resolve(
    arg("--state", join(homedir(), ".agent-workspace", "runners", scope)),
  );
await mkdir(state, { recursive: true, mode: 0o700 });
const store = new Store(join(state, "runner.sqlite")),
  releaseLock = acquireRunnerLock(state);
process.once("exit", releaseLock);
const binding = store.get("binding");
if (binding && (binding.cwd !== cwd || binding.hub !== hub.origin))
  throw Error("Runner state belongs to another workspace or hub");
store.set("binding", { cwd, hub: hub.origin });
const configPath = arg("--config", join(state, "config.json"));
let config;
if (args.includes("--config"))
  config = JSON.parse(await readFile(configPath, "utf8"));
else {
  config = {
    legacyCwd: cwd,
    workspaces: join(state, "workspaces"),
    projects:
      spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
        stdio: "ignore",
      }).status === 0
        ? [
            {
              id:
                basename(cwd)
                  .toLowerCase()
                  .replace(/[^a-z0-9-]/g, "-")
                  .replace(/^[^a-z0-9]+/, "")
                  .slice(0, 64) || "repository",
              name: basename(cwd),
              path: cwd,
            },
          ]
        : [],
    protocol: arg("--protocol", "interactive"),
  };
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
}
config = { ...config, legacyCwd: cwd };
config.connectionsFile = join(state, "connections.json");
config.connectionDirectory = join(state, "repositories");
config.projects = mergeConnections(
  config.projects,
  await loadConnections(config),
);
const effectiveConfig = join(state, "effective-config.json");
function publicProjects() {
  return (config.projects || []).map((p) => ({
    id: p.id,
    name: p.name || p.id,
    deploy: Boolean(p.deploy),
    empty: p.empty === true,
    readOnly: p.readOnly === true,
  }));
}
const nextConfig = effectiveConfig + "." + randomUUID() + ".tmp";
await writeFile(nextConfig, JSON.stringify(config), { mode: 0o600 });
await rename(nextConfig, effectiveConfig);
const identity = store.get("identity") || {
  id: randomUUID(),
  name: arg("--name", basename(cwd)),
};
store.set("identity", identity);
const available = Object.entries(providers)
  .filter(
    ([, p]) =>
      spawnSync(p.command, ["--version"], { stdio: "ignore", timeout: 10000 })
        .status === 0,
  )
  .map(([id, p]) => ({
    id,
    name: p.name,
    ...p.capabilities,
    interactiveApproval: config.protocol !== "print",
    attachments: config.protocol !== "print",
    contextImport: config.protocol !== "print",
  }));
const profiles = new ProfileSync();
let profileTimer;
let bindingRefresh = Promise.resolve();
function refreshBindings() {
  const next = bindingRefresh.then(refreshConfigBindings);
  bindingRefresh = next.catch(() => {});
  return next;
}
async function refreshConfigBindings() {
  const latest = JSON.parse(await readFile(configPath, "utf8"));
  const roots = latest.sharedSkillRoots;
  const servers = latest.sharedMcp;
  const nextProjects = mergeConnections(
    latest.projects,
    await loadConnections({
      ...config,
      connectionRoots: latest.connectionRoots,
    }),
  );
  new Projects({ ...config, projects: nextProjects }, store);
  if (
    (roots !== undefined &&
      (!Array.isArray(roots) ||
        roots.length > 10 ||
        roots.some((p) => typeof p !== "string"))) ||
    (servers !== undefined &&
      (!servers ||
        Array.isArray(servers) ||
        typeof servers !== "object" ||
        Object.keys(servers).length > 40))
  )
    throw Error("Invalid local shared skill/tool configuration");
  const changed =
    JSON.stringify([
      config.sharedSkillRoots,
      config.sharedMcp,
      config.projects,
      config.connectionRoots,
    ]) !==
    JSON.stringify([roots, servers, nextProjects, latest.connectionRoots]);
  if (!changed) return;
  const next = {
    ...config,
    sharedSkillRoots: roots,
    sharedMcp: servers,
    projects: nextProjects,
    connectionRoots: latest.connectionRoots,
  };
  const temporary = effectiveConfig + "." + randomUUID() + ".tmp";
  await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
  await rename(temporary, effectiveConfig);
  config = next;
}
async function publishProjects() {
  await refreshBindings();
  send({
    type: "profile",
    inventory: profiles.snapshot,
    projects: publicProjects(),
  });
}
async function syncProfile() {
  if (!socket?.paired || stopped) return;
  await refreshBindings();
  const snapshot = await profiles.refresh(
    available.map((p) => p.id),
    cwd,
    config,
  );
  const shared = await sharedSkills(cwd, config.sharedSkillRoots);
  for (const profile of Object.values(snapshot.providers)) {
    const sharedItems = shared.items.map((skill) => ({
      name: skill.name,
      source: skill.source,
      enabled: true,
    }));
    const names = new Set(sharedItems.map((s) => s.name));
    profile.skills.items = [
      ...sharedItems,
      ...profile.skills.items.filter((s) => !names.has(s.name)),
    ];
    if (shared.items.length && profile.skills.status === "unavailable")
      profile.skills.status = "partial";
    if (shared.errors || shared.truncated) profile.skills.status = "partial";
  }
  send({ type: "profile", inventory: snapshot, projects: publicProjects() });
  return snapshot;
}
const isolationDomain = createHash("sha256")
  .update(hostname() + ":" + (process.getuid?.() ?? homedir()))
  .digest("hex");
let socket,
  stopped = false,
  failures = 0,
  retry,
  acked = 0,
  pumping = false,
  checking = false;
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
async function alive(id) {
  const row = store.get("worker-start:" + id),
    heartbeat = store.get("worker-heartbeat:" + id);
  if (heartbeat?.finished) return false;
  if (!row && !config.jobStatusTracksPending) return false;
  if (config.jobLauncher) {
    const result = await exec(config.jobLauncher[0], [
      ...config.jobLauncher.slice(1),
      "status",
      id,
    ], { timeout: 10000 }).catch(() => null);
    if (!result && config.jobStatusTracksPending) return null;
    return result?.stdout.trim() === "active";
  }
  if (!row) return false;
  try {
    process.kill(row.pid, 0);
    if (process.platform === "linux") {
      const boot = await readFile("/proc/sys/kernel/random/boot_id", "utf8"),
        start = (await readFile("/proc/" + row.pid + "/stat", "utf8"))
          .split(") ")[1]
          .split(" ")[19];
      return row.boot === boot && row.start === start;
    }
    return Date.now() - (heartbeat?.updated || row.created) < 30000;
  } catch {
    return false;
  }
}
async function launch(id) {
  store.set("worker-launch:" + id, { created: Date.now() });
  if (config.jobLauncher) {
    await exec(
      config.jobLauncher[0],
      [...config.jobLauncher.slice(1), "start", id],
      { timeout: 15000 },
    );
    return;
  }
  const child = spawn(
    process.execPath,
    [
      join(dirname(fileURLToPath(import.meta.url)), "worker.mjs"),
      state,
      id,
      effectiveConfig,
    ],
    { detached: true, stdio: "ignore", env: process.env },
  );
  child.unref();
}
async function execute(task, rejectedTurns) {
  try {
    await refreshBindings();
  } catch {
    send({
      type: "rejected",
      id: task?.id,
      reason:
        "Local shared skill/tool configuration needs repair on the runner",
    });
    return;
  }
  if (
    !task ||
    typeof task.id !== "string" ||
    typeof task.prompt !== "string" ||
    task.prompt.length > 100000 ||
    !available.some((p) => p.id === task.provider) ||
    !permissionModes.includes(task.mode)
  )
    return;
  const old = store.task(task.id);
  if (old) {
    send({
      type: "receipt",
      id: old.id,
      status: old.status,
      nativeId: old.nativeId,
    });
    pump();
    return;
  }
  for (const rejected of rejectedTurns || []) {
    if (store.task(rejected.id)) continue;
    try {
      store.add({ ...rejected, rejectedBeforeLaunch: true }, "failed");
    } catch {
      break;
    }
  }
  if (task.previous) {
    let previous = store.task(task.previous);
    while (previous?.rejectedBeforeLaunch && previous.previous)
      previous = store.task(previous.previous);
    if (previous?.status === "cancelled" &&
        store.get("worker-start:" + previous.id) &&
        !store.get("worker-heartbeat:" + previous.id)?.finished &&
        await alive(previous.id) !== false)
      return; // The hub retries the queued dispatch after the prior process exits.

    if (
      !previous ||
      ![
        "completed",
        "failed",
        "cancelled",
        ...(task.recover ? ["uncertain"] : []),
      ].includes(previous.status)
    ) {
      send({
        type: "rejected",
        id: task.id,
        reason:
          "Prior run must stop; uncertain work requires explicit checkpoint recovery",
      });
      return;
    }
  }
  if (
    deploymentRequested(task) &&
    (!editableMode(task.mode) || !config.projects?.find((p) => p.id === task.project)?.deploy)
  ) {
    send({
      type: "rejected",
      id: task.id,
      reason: "This repository has no deployment profile",
    });
    return;
  }
  try {
    const active = store.activeTasks();
    const legacyConflict = !task.project && active.some(
      (other) => !other.project && (editableMode(other.mode) || editableMode(task.mode)),
    );
    const maxJobs = config.maxJobs || 2;
    const reason = active.length >= maxJobs
      ? `Runner is at capacity (${active.length}/${maxJobs} active tasks). Finish or stop an active task, then send again.`
      : legacyConflict
        ? "The shared workspace is busy. Finish or stop its active task, then send again."
        : null;
    if (!store.add(task, reason ? "failed" : "queued")) return;
    if (reason) {
      store.event(task.id, { type: "error", text: reason });
    } else {
      await launch(task.id);
    }
  } catch (e) {
    store.status(task.id, "uncertain");
    store.event(task.id, { type: "error", text: e.message });
  }
  send({ type: "receipt", id: task.id, status: store.task(task.id).status });
  pump();
}
async function pollDeployments() {
  for (const row of store.entries("deployment")) {
    const prior = row.value;
    if (
      ![
        "queued",
        "queued-or-uncertain",
        "validating",
        "building",
        "deploying",
        "waiting-approval",
        "waiting-admission",
      ].includes(prior.status)
    )
      continue;
    const task = store.task(prior.taskId),
      profile = config.projects?.find((p) => p.id === task?.project);
    if (!profile?.deployCommand?.length) continue;
    try {
      const { stdout } = await exec(
        profile.deployCommand[0],
        [...profile.deployCommand.slice(1), "status", prior.taskId],
        { timeout: 10000, maxBuffer: 32000 },
      );
      const value = JSON.parse(stdout);
      const current = store.deployment(task.conversationId, {
        ...value,
        updated: value.updated || Date.now(),
      });
      if (JSON.stringify(prior) !== JSON.stringify(current))
        store.event(task.id, { type: "deploy-receipt", deployment: current });
    } catch {
      /* Keep the last receipt with its timestamp; no release action is retried. */
    }
  }
}
async function recover() {
  if (checking) return;
  checking = true;
  try {
    for (const task of store.tasks()) {
      if (!["queued", "running", "waiting-approval"].includes(task.status))
        continue;
      if (await alive(task.id) !== false) continue;
      if (task.status === "queued" && !store.get("worker-start:" + task.id)) {
        const attempt = store.get("worker-launch:" + task.id);
        if (!attempt) {
          await launch(task.id);
          continue;
        }
        if (Date.now() - attempt.created < 15000) continue;
      }
      store.status(task.id, "uncertain");
      store.event(task.id, {
        type: "status",
        status: "uncertain",
        nativeId: task.nativeId,
        message:
          "Worker no longer exists. Continue from checkpoint to reconcile; no operation was replayed.",
      });
    }
    await pollDeployments();
    pump();
  } finally {
    checking = false;
  }
}
async function queueNativeFollowUp({
  id,
  requestId,
  prompt,
  action,
  queuedSubmissionId,
  offset,
}) {
  const task = store.task(id);
  if (
    config.protocol === "print" ||
    !["codex", "claude"].includes(task?.provider) ||
    !["running", "waiting-approval"].includes(task.status)
  )
    throw Error("Native queue is unavailable for this turn");
  const requestKey = "native-queue-request:" + id;
  const receiptKey = "native-queue-receipt:" + requestId;
  const expires = Date.now() + 5000;
  store.pruneExpired("native-queue-request");
  store.pruneExpired("native-queue-receipt");
  if (
    !store.claim(requestKey, {
      requestId,
      prompt,
      action,
      queuedSubmissionId,
      offset,
      expires,
    })
  )
    throw Error("A follow-up is already being sent to the native provider");
  const receiptDeadline = expires + (action === "steer" ? 26000 : 12000);
  while (Date.now() < receiptDeadline) {
    const receipt = store.take(receiptKey);
    if (receipt) {
      if (receipt.error) throw Error(receipt.error);
      return {
        queuedSubmissionId: receipt.queuedSubmissionId,
        ...(typeof receipt.steered === "boolean" ? { steered: receipt.steered } : {}),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Error(
    "The native provider did not acknowledge the follow-up. Check the native session before retrying.",
  );
}
async function control(message) {
  try {
    if (message.action !== "native-follow-up") await refreshBindings();
    const result =
      message.action === "native-follow-up"
        ? await queueNativeFollowUp(message.args)
        : message.action === "profile"
          ? await syncProfile()
          : await runnerAction(
              config,
              store,
              message.action,
              message.args || {},
              { onConnectionsChanged: publishProjects },
            );
    const token = store.get("hub:" + hub.origin)?.token;
    const url = new URL("/runner/control-result", hub);
    url.searchParams.set("id", message.id);
    await fetch(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "X-Runner-ID": identity.id,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ result }),
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    const token = store.get("hub:" + hub.origin)?.token;
    const url = new URL("/runner/control-result", hub);
    url.searchParams.set("id", message.id);
    await fetch(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "X-Runner-ID": identity.id,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ error: e.message }),
      signal: AbortSignal.timeout(10000),
    }).catch(() => {});
  }
}
function connect() {
  const url = new URL("/runner", hub);
  url.protocol = hub.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(url, { maxPayload: 2 * 1024 * 1024 });
  socket.on("open", () =>
    send({
      type: "hello",
      ...identity,
      providers: available,
      inventory: profiles.snapshot,
      projects: publicProjects(),
      browser: Boolean(config.browserCommand),
      isolationDomain,
      token: store.get("hub:" + hub.origin)?.token,
    }),
  );
  socket.on("message", (raw) => {
    try {
      const m = JSON.parse(raw);
      if (m.type === "pair")
        console.log(
          `Pair this runner: open ${hub.origin} and enter ${m.code} (expires in 5 minutes).`,
        );
      if (m.type === "paired") {
        if (m.token) store.set("hub:" + hub.origin, { token: m.token });
        socket.paired = true;
        acked = m.after || 0;
        failures = 0;
        console.log("Connected: " + identity.name);
        void syncProfile().catch(() => {});
        pump();
      }
      if (m.type === "ack") {
        acked = Math.max(acked, m.seq || 0);
        pump();
      }
      if (!socket.paired) return;
      if (m.type === "task") void execute(m.task, m.rejectedTurns);
      if (m.type === "stop") store.set("cancel:" + m.id, { requested: true });
      if (m.type === "decision") {
        store.decide("approval:" + m.id, m.decision);
        pump();
      }
      if (m.type === "control") void control(m);
    } catch {}
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    if (!stopped)
      retry = setTimeout(
        connect,
        Math.min(15000, 1000 * 2 ** Math.min(failures++, 4)),
      );
  });
}
connect();
profileTimer = setInterval(() => void syncProfile().catch(() => {}), 60000);
await recover();
const heartbeat = setInterval(() => {
  if (socket?.readyState === WebSocket.OPEN) socket.ping();
  pump();
  void recover();
}, 2000);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(retry);
    clearInterval(heartbeat);
    clearInterval(profileTimer);
    closeProfileReaders();
    socket?.close();
    releaseLock();
    store.close();
    process.exit(0);
  });
