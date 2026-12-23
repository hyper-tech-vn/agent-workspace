import { readFile } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./store.mjs";
import { Projects } from "./projects.mjs";
import { prepareTurn, finalText, workspaceRevision } from "./task-context.mjs";
import { deploymentRequested } from "./deployment-intent.mjs";
import { ApprovalQueue } from "./approvals.mjs";
import { runInteractive } from "./interactive-providers.mjs";
import { runNative } from "./providers.mjs";
import { inputFile } from "./files.mjs";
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
    source: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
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
  if (store.get("cancel:" + id)?.requested) controller.abort();
  controller.signal.throwIfAborted();
  store.status(id, "running");
  emit({ type: "status", status: "running" });
  const projects = new Projects(config, store),
    workspace = await projects.workspace(task);
  store.patchTask(id, {
    ...(config.nativeProfile ? { nativeProfile: config.nativeProfile } : {}),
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
    for (const meta of task.files) {
      const loaded = await inputFile(store, task, meta, workspace.cwd);
      attachments.push({ ...meta, path: loaded.path });
    }
  }
  const prepared = await prepareTurn(store, task, workspace.cwd, config);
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
    "\n\nWorkspace contract: a plain folder has no Git features and authorized edits use its original files; never initialize Git or commit its files automatically. Each Git repository has one protected main worktree at workspace/<repo>/main and feature worktrees under workspace/<repo>/features/. Edit only this task feature worktrees. Use repository_catalog and repository_context to inspect connected repositories and current architecture. Open repository_workspace before editing a related repository; use its own instructions, tests and PR. The protected main folder tracks each repository configured base branch, which may have another name. Interpret merge main into feature as origin/<configured-base> → this feature; merge feature into main means a feature → configured-base PR with passing checks and normal review gates. If the user says only merge main and direction is unclear, inspect task intent and ask for the direction before mutating Git. Push means push this feature normally, never main or force. Cleanup means remove only an inactive clean feature whose exact HEAD is verified merged; preserve main, unrelated work and unmerged changes. Main updates are fast-forward only. Use the brain MCP task_context/checkpoint tools to recover full history. When the owner must choose between options or explicitly authorize an action, call the Brain ask_user tool with a question and concrete choices. Wait for their answer instead of writing a list of choices in chat. Keep any existing external approval gates. Save a structured checkpoint before stopping. Publish output images/files with publish_artifact so the owner can preview/download them. Use git_status/git_plan/git_apply for reviewed Git operations; never force-push or delete main.";
  if (process.env.QA_SERVICE)
    prompt +=
      "\n\nFor UI QA, use the current feature workspace and documented QA entry point. Start the app on the assigned worker address QA_PREVIEW_HOST with a port in 4100–4199. Invoke with-preview http://ADDRESS:PORT/health APP [ARGS...] -- workspace-qa PLAN.json SCREENSHOT.png. The QA browser runs in a separate pod and reaches only this task's app origin. The plan supports path, viewport width/height and click, fill, visible, and text steps with selectors. Assert the requested behavior, then attach the resulting image with publish_artifact. Use approved QA data, and keep the daily verification and deployment workflows separate.";
  else if (process.env.WORKSPACE_PREVIEW === "1")
    prompt +=
      "\n\nFor a request to run the app, check the UI or take a screenshot, use this conversation's current feature workspace and the project's documented QA entry point. Run app and browser together with with-preview http://127.0.0.1:PORT/health APP [ARGS...] -- SCRIPT [ARGS...]. Use a loopback-only listener and isolated QA credentials/data where needed. The script should use playwright-cli to open the preview, assert the requested UI behavior, save a screenshot in the conversation workspace and close the browser. Publish the screenshot using publish_artifact. State which workflow and viewport you actually checked. Do not use production data as a fallback, start the daily verification workflow, or deploy unless explicitly requested.";
  if (attachments.length)
    prompt +=
      "\nUser attachments (read only the supplied files):\n" +
      attachments
        .map((f) =>
          JSON.stringify({ name: f.name, path: f.path, mime: f.mime }),
        )
        .join("\n");
  const project = task.project ? projects.project(task.project) : null;
  if (deploymentRequested(task)) {
    if (!project?.deploy)
      throw Error(
        "Deploy was requested but this project has no trusted deployment profile",
      );
    prompt +=
      ((task.autoDeploy ?? task.deploy) ? "\n\nAutomatic deployment after implementation is enabled." : "\n\nThe current user turn explicitly requests deployment.") +
      " Use the existing release workflow for the requested environment and scope. Check the published base, current runtime, dirty changes, and prior receipts before choosing the target or publishing. Preserve reviewer/environment gates. Reuse completed checks for unchanged source; use the normal CI gate and do not launch duplicate heavy verification. Follow the exact revision/pipeline through rollout and verify the requested behavior. For a project without an adapter, use deploy_status with the exact GitHub run and source of the change being released. Do not register a run for the baseline as the receipt for a new release. Report real blockers with their URLs; a completed reply or successful build is not proof of rollout. Trusted project deployment instructions:\n" +
      project.deploy;
  } else
    prompt +=
      "\n\nAutomatic deployment after implementation is disabled. Do not publish or deploy unprompted. An explicit user instruction to publish or deploy still uses the configured project's normal release workflow and its existing gates. Follow the user's actual scope and target.";
  if (project?.deploy && !deploymentRequested(task))
    prompt += "\nTrusted project release workflow, for an explicit user request only:\n" + project.deploy;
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
    nativeTask = {
      ...task,
      ...(task.contextImport ? { mode: "read-only" } : {}),
      prompt: task.contextImport ? prepared.prompt : prompt,
      nativeId: prepared.nativeId,
      attachments,
    };
  let outcome;
  if (task.contextImport && config.protocol === "print")
    throw Error("This runner does not support native context import");
  if (config.protocol === "print") {
    const run = runNative(nativeTask, workspace.cwd, emit);
    controller.signal.addEventListener("abort", () => run.stop(), {
      once: true,
    });
    outcome = await run.done;
  } else
    outcome = await runInteractive(nativeTask, workspace.cwd, {
      emit,
      approval: task.contextImport ? { ask: async () => ({ allow: false }) } : approval,
      signal: controller.signal,
      mcp: task.contextImport ? undefined : mcp,
      sharedMcp: task.contextImport ? {} : config.sharedMcp || {},
      receiveFollowUp: !task.contextImport && ["codex", "claude"].includes(task.provider)
        ? () => {
            const request = store.take("native-queue-request:" + id);
            if (!request || Date.now() >= request.expires) return null;
            return {
              ...request,
              acknowledge(receipt) {
                store.set("native-queue-receipt:" + request.requestId, {
                  ...receipt,
                  expires: Date.now() + 60000,
                });
              },
            };
          }
        : undefined,
    });
  if (task.contextImport) {
    emit({
      type: "status",
      ...outcome,
      nativeId: outcome.nativeId || workerNativeId,
    });
  } else {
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
          [
            "tool-result",
            "git-result",
            "artifact",
            "deploy-receipt",
            "repository-workspace",
          ].includes(e.type),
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
  }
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
