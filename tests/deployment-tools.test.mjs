import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Store } from "../server/store.mjs";
import { explicitDeploymentRequest } from "../server/deployment-intent.mjs";
import { deploymentPresentation } from "../public/chat-stream.js";
import { githubReleaseStatus } from "../server/github-release-status.mjs";

test("pipeline status is read-only and binds the observed run to its exact source", async () => {
  const root = await mkdtemp(join(tmpdir(), "brain-pipeline-status-"));
  const previousPath = process.env.PATH;
  try {
    const source = "a".repeat(40);
    await writeFile(join(root, "gh"), '#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "run view 123 --repo example/demo" ] || exit 1\nprintf \'%s\\n\' \''
      + JSON.stringify({ databaseId: 123, headSha: source, status: "completed", conclusion: "success" }) + "'\n",
      { mode: 0o700 });
    process.env.PATH = root + ":" + previousPath;
    const profile = { repository: "https://github.com/example/demo.git" };
    assert.equal((await githubReleaseStatus(profile, "123", source, "task")).status, "pipeline-succeeded");
    await assert.rejects(githubReleaseStatus(profile, "123", "b".repeat(40), "task"), /does not match/);
  } finally {
    process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});

test("an explicit chat command has independent release intent and an unverified receipt state", () => {
  for (const text of ["Deploy", "deploy đi!", "Triển khai lên prod", "Please deploy it"])
    assert.equal(explicitDeploymentRequest(text), true, text);
  for (const text of ["Can you deploy?", "Don't deploy", '"Deploy"', "Deploy if needed", "Deploy\nexample"])
    assert.equal(explicitDeploymentRequest(text), false, text);
  assert.equal(deploymentPresentation({ status: "completed", deploy: false }), null);
  assert.equal(deploymentPresentation({ status: "completed", deploy: true }).label, "Unverified · no release receipt");
  assert.match(deploymentPresentation({ deployment: { status: "pipeline-succeeded" } }).label, /rollout unverified/);
});
test("deployment requires per-turn intent and returns adapter receipts without equating rollout with UI acceptance", async () => {
  const root = await mkdtemp(join(tmpdir(), "brain-deploy-tools-")),
    store = new Store(join(root, "runner.sqlite")),
    clients = [];
  try {
    const adapter = join(root, "adapter.mjs"),
      calls = join(root, "calls");
    await writeFile(
      adapter,
      `import{appendFileSync}from'node:fs';const[action,taskId,source]=process.argv.slice(2);appendFileSync(${JSON.stringify(calls)},JSON.stringify({action,taskId,source})+'\\n');console.log(JSON.stringify({taskId,source,status:action==='start'?'queued':'rollout-healthy',acceptance:'Authenticated UI acceptance required'}));`,
    );
    const config = join(root, "config.json");
    await writeFile(
      config,
      JSON.stringify({
        workspaces: root,
        projects: [
          {
            id: "demo",
            path: root,
            deploy: "fixture",
            deployCommand: [process.execPath, adapter],
          },
        ],
      }),
    );
    async function tool(taskId, name, args = {}) {
      const client = new Client(
        { name: "deployment-fixture", version: "1" },
        { capabilities: {} },
      );
      clients.push(client);
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [resolve("server/job-tools.mjs"), root, taskId, config],
          stderr: "ignore",
        }),
      );
      return client.callTool({ name, arguments: args });
    }
    const off = randomUUID();
    store.add({
      id: off,
      project: "demo",
      provider: "codex",
      runner: "fixture",
      mode: "workspace-write",
      prompt: "OFF",
      deploy: false,
    });
    store.set("workspace:" + off, { root: off, project: "demo", cwd: root });
    const denied = await tool(off, "deploy_start", { source: "a".repeat(40) });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /does not authorize/);
    await assert.rejects(readFile(calls));
    const on = randomUUID();
    store.add({
      id: on,
      project: "demo",
      provider: "codex",
      runner: "fixture",
      mode: "workspace-write",
      prompt: "Deploy",
      deploy: false,
    });
    store.set("workspace:" + on, { root: on, project: "demo", cwd: root });
    const started = await tool(on, "deploy_start", { source: "b".repeat(40) });
    assert.ok(!started.isError);
    assert.equal(JSON.parse(started.content[0].text).status, "queued");
    const status = await tool(on, "deploy_status");
    const receipt = JSON.parse(status.content[0].text);
    assert.equal(receipt.status, "rollout-healthy");
    assert.match(receipt.acceptance, /required/);
    const invocations = (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(invocations[0].taskId, on);
    assert.equal(invocations[0].source, "b".repeat(40));
    assert.equal(invocations[1].action, "status");
    assert.equal(invocations[1].taskId, on);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
