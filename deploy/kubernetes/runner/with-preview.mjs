#!/usr/bin/env node
import { mkdtemp, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";

const [urlText, ...args] = process.argv.slice(2);
const split = args.indexOf("--");
const url = new URL(urlText);
const sharedQa = process.env.QA_SERVICE && args[split + 1] === "workspace-qa" &&
  url.hostname === process.env.QA_PREVIEW_HOST && Number(url.port) >= 4100 && Number(url.port) <= 4199;
if (
  url.protocol !== "http:" || (url.hostname !== "127.0.0.1" && !sharedQa) ||
  !url.port || url.username || url.password || split < 1 || split === args.length - 1
) throw Error("Usage: with-preview http://127.0.0.1:PORT/health APP [ARGS...] -- BROWSER_SCRIPT [ARGS...]");

const scratch = await mkdtemp(join(tmpdir(), "workspace-preview-"));
await chmod(scratch, 0o700);
const controller = new AbortController();
const processes = [];
const stop = () => controller.abort();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, stop);
const deadline = setTimeout(stop, 10 * 60 * 1000);
function launch(command, args, env) {
  const child = spawn(command, args, { detached: true, stdio: "inherit", env });
  const result = new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  processes.push(child);
  return result;
}
function signalGroups(signal) {
  for (const { pid } of processes) {
    if (!pid) continue;
    try { process.kill(-pid, signal); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}
try {
  const env = {
    ...process.env, TMPDIR: scratch,
    XDG_RUNTIME_DIR: scratch,
    PLAYWRIGHT_CLI_SESSION: "preview-" + scratch.split("-").at(-1).toLowerCase(),
    PREVIEW_ORIGIN: url.origin,
  };
  const app = launch(args[0], args.slice(1, split), env);
  const readyUntil = Date.now() + 90_000;
  for (;;) {
    controller.signal.throwIfAborted();
    const ready = await Promise.race([
      app.then(() => { throw Error("Preview app exited before readiness"); }),
      fetch(url, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]),
        redirect: "manual",
      }).then(async (response) => {
        await response.body?.cancel();
        return response.ok;
      }).catch(() => false),
    ]);
    if (ready) break;
    if (Date.now() >= readyUntil) throw Error("Preview app did not become ready within 90 seconds");
    await pause(500, undefined, { signal: controller.signal });
  }
  const browser = launch(args[split + 1], args.slice(split + 2), env);
  const result = await Promise.race([
    browser,
    app.then(() => { throw Error("Preview app exited before browser checks finished"); }),
    pause(10 * 60 * 1000, undefined, { signal: controller.signal }),
  ]);
  if (result?.error) throw result.error;
  if (result?.code !== 0) throw Error("Preview browser script did not finish successfully");
} finally {
  clearTimeout(deadline);
  controller.abort();
  signalGroups("SIGTERM");
  await pause(800);
  signalGroups("SIGKILL");
  await rm(scratch, { recursive: true, force: true });
}
