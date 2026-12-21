import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Projects, git } from "../server/projects.mjs";
import { Store } from "../server/store.mjs";
test("real task MCP discovers related context, isolates features and Git plans, and refuses read-only edits", async () => {
  const root = await realpath(
      await mkdtemp(join(tmpdir(), "repository-tools-")),
    ),
    store = new Store(join(root, "runner.sqlite")),
    clients = [];
  try {
    const config = { workspaces: join(root, "workspaces"), projects: [] };
    for (const id of ["one", "two"]) {
      const path = join(root, id);
      await mkdir(path);
      execFileSync("git", ["init", "-b", "main", path], { stdio: "ignore" });
      await git(path, ["config", "user.name", "Fixture"]);
      await git(path, ["config", "user.email", "fixture@localhost"]);
      await writeFile(join(path, "AGENTS.md"), "Instructions for " + id);
      await writeFile(join(path, "README.md"), id + " architecture");
      await git(path, ["add", "."]);
      await git(path, ["commit", "-m", "base"]);
      const origin = join(root, id + ".git");
      execFileSync("git", ["clone", "--bare", path, origin], {
        stdio: "ignore",
      });
      await git(path, ["remote", "add", "origin", origin]);
      config.projects.push({ id, path, deploy: "fixture" });
    }
    const configPath = join(root, "effective-config.json");
    await writeFile(configPath, JSON.stringify(config));
    const projects = new Projects(config, store),
      id = randomUUID();
    store.add({
      id,
      project: "one",
      provider: "codex",
      runner: "fixture",
      mode: "workspace-write",
      deploy: true,
      prompt: "multi repository",
    });
    const primary = await projects.workspace(store.task(id));
    store.set("workspace:" + id + ":one", null);
    async function client(taskId) {
      const c = new Client(
        { name: "repository-fixture", version: "1" },
        { capabilities: {} },
      );
      clients.push(c);
      await c.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [resolve("server/job-tools.mjs"), root, taskId, configPath],
          stderr: "ignore",
        }),
      );
      return c;
    }
    const c = await client(id),
      call = async (name, args = {}) => {
        const r = await c.callTool({ name, arguments: args });
        assert.ok(!r.isError, r.content[0].text);
        return JSON.parse(r.content[0].text);
      };
    store.status(id, "running");
    const reply = call("ask_user", {
      question: "How will you handle the review?",
      options: ["I will review", "Skip this review"],
    });
    let question;
    for (let attempt = 0; attempt < 100 && !question; attempt++) {
      question = store
        .entries("approval")
        .map(({ value }) => value)
        .find((value) => value.taskId === id && value.status === "pending");
      if (!question) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(question.kind, "question");
    assert.deepEqual(question.details.questions[0].options, [
      { label: "I will review" },
      { label: "Skip this review" },
    ]);
    assert.equal(
      store.decide("approval:" + question.id, {
        allow: true,
        answers: { response: { answers: ["I will review"] } },
      }),
      true,
    );
    assert.deepEqual(await reply, { answer: "I will review" });
    assert.equal((await call("repository_catalog")).repositories.length, 2);
    assert.equal(
      (await call("repository_context", { project: "two" })).documents.find(
        (d) => d.path === "AGENTS.md",
      ).text,
      "Instructions for two",
    );
    const receipt = store
      .taskEvents(id)
      .map((r) => r.event)
      .find((e) => e.type === "tool-result" && e.tool === "repository_context");
    assert.match(
      receipt.documents.find((d) => d.path === "AGENTS.md").hash,
      /^[a-f0-9]{64}$/,
    );
    assert.doesNotMatch(
      JSON.stringify(receipt),
      /Instructions for two|two architecture/,
    );
    assert.equal(
      (await call("git_status", { project: "one" })).project,
      "one",
      "legacy primary workspace remains addressable",
    );
    const secondary = await call("repository_workspace", { project: "two" });
    assert.notEqual(secondary.cwd, primary.cwd);
    assert.equal(
      (await call("repository_workspace", { project: "two" })).cwd,
      secondary.cwd,
    );
    await writeFile(join(secondary.cwd, ".env"), "fixture-private");
    const blocked = await c.callTool({
      name: "repository_read",
      arguments: { project: "two", worktree: "feature", path: ".env" },
    });
    assert.equal(blocked.isError, true);
    assert.equal(
      (
        await call("repository_read", {
          project: "two",
          worktree: "feature",
          path: "README.md",
        })
      ).text,
      "two architecture",
    );
    await rm(join(secondary.cwd, ".env"));
    const plan = await call("git_plan", {
      project: "two",
      operation: "push-feature",
    });
    const other = randomUUID();
    store.add({
      id: other,
      project: "one",
      provider: "codex",
      runner: "fixture",
      mode: "workspace-write",
      prompt: "different conversation",
    });
    await projects.workspace(store.task(other));
    const foreign = await (
      await client(other)
    ).callTool({ name: "git_apply", arguments: { planId: plan.id } });
    assert.equal(foreign.isError, true);
    assert.match(foreign.content[0].text, /outside this task/);
    await call("git_apply", { planId: plan.id });
    assert.equal(
      await git(secondary.cwd, ["rev-parse", "origin/" + secondary.branch]),
      await git(secondary.cwd, ["rev-parse", "HEAD"]),
    );
    await assert.rejects(
      git(primary.cwd, ["rev-parse", "--verify", "origin/" + primary.branch]),
    );
    const ro = randomUUID();
    store.add({
      id: ro,
      project: "one",
      provider: "codex",
      runner: "fixture",
      mode: "read-only",
      prompt: "read architecture",
    });
    await projects.workspace(store.task(ro));
    const denied = await (
      await client(ro)
    ).callTool({ name: "repository_workspace", arguments: { project: "two" } });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /read-only/);
    assert.equal(store.get("workspace:" + id).project, "one");
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
