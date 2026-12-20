import { readFile, mkdir, writeFile, rename, unlink } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { Store } from "./store.mjs";
import { Projects } from "./projects.mjs";
import { prepareTurn, finalText, workspaceRevision } from "./task-context.mjs";
import { ApprovalQueue } from "./approvals.mjs";
import { runInteractive } from "./interactive-providers.mjs";
import { runNative } from "./providers.mjs";
import { MAX_FILE } from "./files.mjs";
process.umask(0o077);
const [state, id, configPath] = process.argv.slice(2);
if (!state || !/^[0-9a-f-]{36}$/.test(id) || !configPath)
  throw Error("Worker requires a scoped task");
const store = new Store(join(state, "runner.sqlite")),
  task = store.task(id),
  config = JSON.parse(await readFile(configPath, "utf8"));
if (!task || task.status !== "queued") process.exit(0);
const boot = await readFile("/proc/sys/kernel/random/boot_id", "utf8").catch(
    () => "",
  ),
  start =
    process.platform === "linux"
      ? (await readFile("/proc/self/stat", "utf8"))
          .split(") ")[1]
          .split(" ")[19]
      : null;
if (
  !store.claim("worker-start:" + id, {
    pid: process.pid,
    boot,
    start,
    created: Date.now(),
  })
)
  process.exit(0);
const controller = new AbortController();
let heartbeat,
  workerNativeId = task.nativeId || null,
  displayBytes = 0;
const emit = (event) => {
  if (event.type === "delta" || event.type === "message") {
    displayBytes += Buffer.byteLength(event.text || "");
    if (displayBytes > 8 * 1024 * 1024 && event.type === "delta") return;
    if ((event.text || "").length > 200000)
      event = {
        ...event,
        text:
          event.text.slice(0, 200000) +
          "\n[Display truncated; native history retains the original.]",
      };
  }
  store.event(id, event);
  if (event.type === "native" && event.id) {
    workerNativeId = event.id;
    store.status(id, "running", event.id);
  }
  if (event.type === "status") store.status(id, event.status, event.nativeId);
};
heartbeat = setInterval(() => {
  store.set("worker-heartbeat:" + id, {
    pid: process.pid,
    updated: Date.now(),
  });
  if (store.get("cancel:" + id)?.requested) controller.abort();
}, 1000);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => controller.abort());
try {
  store.status(id, "running");
  emit({ type: "status", status: "running" });
  const projects = new Projects(config, store),
    workspace = await projects.workspace(task);
  store.patchTask(id, {
    workspace: {
      project: workspace.project,
      root: workspace.root,
      branch: workspace.branch,
      path: workspace.cwd,
    },
  });
  emit({
    type: "workspace",
    workspace: {
      project: workspace.project,
      root: workspace.root,
      branch: workspace.branch,
    },
  });
  const attachments = [];
  if (task.files?.length) {
    const identity = store.get("identity"),
      binding = store.get("binding"),
      token = store.get("hub:" + binding.hub)?.token;
    const folder = join(workspace.cwd, ".brain", "uploads");
    await mkdir(folder, { recursive: true, mode: 0o700 });
    for (const meta of task.files) {
      const url = new URL("/runner/file", binding.hub);
      url.searchParams.set("task", id);
      url.searchParams.set("id", meta.id);
      const response = await fetch(url, {
        headers: {
          Authorization: "Bearer " + token,
          "X-Runner-ID": identity.id,
        },
        signal: AbortSignal.timeout(900000),
      });
      if (!response.ok) throw Error("Attached file is unavailable");
      const chunks = [];
      let size = 0;
      for await (const part of response.body) {
        size += part.length;
        if (size > MAX_FILE) throw Error("Attachment exceeds size limit");
        chunks.push(part);
      }
      const data = Buffer.concat(chunks);
      if (createHash("sha256").update(data).digest("hex") !== meta.sha256)
        throw Error("Attachment integrity check failed");
      const suffix =
          meta.mime === "image/png"
            ? ".png"
            : meta.mime === "image/jpeg"
              ? ".jpg"
              : meta.mime === "image/webp"
                ? ".webp"
                : meta.mime === "image/gif"
                  ? ".gif"
                  : ".bin",
        path = join(folder, meta.id + suffix);
      await writeFile(path, data, { mode: 0o600 });
      attachments.push({ ...meta, path });
    }
  }
  const prepared = await prepareTurn(store, task, workspace.cwd);
  store.set("context:" + id, prepared.context);
  if (task.previous)
    emit({
      type: "handoff",
      from: store.task(task.previous).provider,
      to: task.provider,
      resumed: Boolean(prepared.nativeId),
      transferredTurns: prepared.context.history.length,
    });
  let prompt =
    prepared.prompt +
    "\n\nWorkspace contract: each repository has one protected main worktree at workspace/<repo>/main and feature worktrees under workspace/<repo>/features/. Edit only this task feature worktree. Interpret merge main into feature as origin/main → this feature; merge feature into main means a feature → main PR with passing checks and normal review gates. If the user says only merge main and direction is unclear, inspect task intent and ask for the direction before mutating Git. Push means push this feature normally, never main or force. Cleanup means remove only an inactive clean feature whose exact HEAD is verified merged; preserve main, unrelated work and unmerged changes. Main updates are fast-forward only. Use the brain MCP task_context/checkpoint tools to recover full history. Save a structured checkpoint before stopping. Publish output images/files with publish_artifact so the owner can preview/download them. Use git_status/git_plan/git_apply for reviewed Git operations; never force-push or delete main.";
  if (attachments.length)
    prompt +=
      "\nUser attachments (read only the supplied files):\n" +
      attachments
        .map((f) =>
          JSON.stringify({ name: f.name, path: f.path, mime: f.mime }),
        )
        .join("\n");
  const project = task.project ? projects.project(task.project) : null;
  if (task.deploy) {
    if (!project?.deploy)
      throw Error(
        "Deploy was requested but this project has no trusted deployment profile",
      );
    prompt +=
      "\n\nDEPLOY WHEN FINISHED: ON. After implementing, run the required tests, push the feature branch, use the normal PR/release pipeline, preserve enforced reviewer/environment gates, monitor the exact commit/image and verify production. If a gate needs a human, leave the task waiting with its exact URL; never bypass or report it deployed. Trusted project deployment instructions:\n" +
      project.deploy;
  } else
    prompt +=
      "\n\nDEPLOY WHEN FINISHED: OFF. Stop after implementation and validation; do not automatically push, merge or deploy. Prepare a clear result and wait for a subsequent explicit request.";
  if (store.get("cancel:" + id)?.requested) controller.abort();
  controller.signal.throwIfAborted();
  const approval = new ApprovalQueue(store, id, emit, controller.signal);
  const mcp = {
      command: process.execPath,
      args: [
        join(dirname(fileURLToPath(import.meta.url)), "job-tools.mjs"),
        state,
        id,
        configPath,
      ],
    },
    nativeTask = { ...task, prompt, nativeId: prepared.nativeId, attachments };
  let outcome;
  if (config.protocol === "print") {
    const run = runNative(nativeTask, workspace.cwd, emit);
    controller.signal.addEventListener("abort", () => run.stop(), {
      once: true,
    });
    outcome = await run.done;
  } else
    outcome = await runInteractive(nativeTask, workspace.cwd, {
      emit,
      approval,
      signal: controller.signal,
      mcp,
      sharedMcp: config.sharedMcp || {},
    });
  const authored = store.get("checkpoint:" + task.conversationId) || {},
    events = store.taskEvents(id);
  const checkpoint = {
    ...authored,
    version: 2,
    lastRun: {
      id,
      provider: task.provider,
      status: outcome.status,
      nativeId: outcome.nativeId || workerNativeId,
      summary: finalText(events).slice(-12000),
    },
    revision: workspaceRevision(workspace.cwd),
    updated: Date.now(),
    toolReceipts: events
      .map((r) => r.event)
      .filter((e) =>
        ["tool-result", "git-result", "artifact", "deploy-receipt"].includes(
          e.type,
        ),
      )
      .slice(-12)
      .map((e) => ({ ...e, ...(e.text ? { text: e.text.slice(-1500) } : {}) })),
  };
  store.set("checkpoint:" + task.conversationId, checkpoint);
  emit({ type: "checkpoint", checkpoint });
  emit({
    type: "status",
    ...outcome,
    nativeId: outcome.nativeId || workerNativeId,
  });
} catch (error) {
  emit({ type: "error", text: error.message });
  emit({
    type: "status",
    status: controller.signal.aborted ? "cancelled" : "uncertain",
    nativeId: workerNativeId,
    message:
      "Inspect the durable checkpoint and native history before continuing; no action was replayed.",
  });
} finally {
  clearInterval(heartbeat);
  store.set("worker-heartbeat:" + id, {
    pid: process.pid,
    updated: Date.now(),
    finished: true,
  });
  store.close();
}
