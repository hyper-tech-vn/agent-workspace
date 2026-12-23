#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { maxImageBytes, previewOrigin } from "./contract.mjs";

const [planPath, output] = process.argv.slice(2);
const { QA_SERVICE, QA_PREVIEW_HOST, PREVIEW_ORIGIN } = process.env;
if (!planPath || !output || !/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.svc(?::8080)?$/.test(QA_SERVICE ?? ""))
  throw Error("Usage inside with-preview: workspace-qa PLAN.json SCREENSHOT.png");
const preview = new URL(PREVIEW_ORIGIN);
const port = Number(preview.port);
if (preview.origin !== previewOrigin(QA_PREVIEW_HOST, port))
  throw Error("QA preview must bind to the assigned worker address");
const plan = JSON.parse(await readFile(planPath, "utf8"));
const deadline = Date.now() + 90000;
let response;
while (Date.now() < deadline) {
  response = await fetch("http://" + QA_SERVICE + "/screenshot", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...plan, port }), redirect: "error",
    signal: AbortSignal.timeout(Math.min(50000, Math.max(1, deadline - Date.now()))),
  });
  if (response.status !== 429) break;
  await response.body?.cancel();
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
if (!response?.ok || response.headers.get("content-type") !== "image/png")
  throw Error("QA capture failed with HTTP " + (response?.status ?? "timeout"));
const chunks = [];
let size = 0;
for await (const chunk of response.body) {
  size += chunk.length;
  if (size > maxImageBytes) throw Error("QA screenshot exceeds its artifact limit");
  chunks.push(chunk);
}
const image = Buffer.concat(chunks);
if (!image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
  throw Error("QA returned an invalid screenshot");
await writeFile(output, image, { mode: 0o600, flag: "wx" });
console.log("QA screenshot:", output);
