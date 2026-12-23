import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../server/store.mjs";
import { prepareTurn, contextCatalog } from "../server/task-context.mjs";

test("a long repository AGENTS file remains available as an instruction reference", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-long-instructions-"));
  try {
    const document = "Keep release review.\n".repeat(1800);
    assert.ok(Buffer.byteLength(document) > 32000);
    await writeFile(join(root, "AGENTS.md"), document);
    const { instructions } = await contextCatalog(root);
    assert.deepEqual(Object.keys(instructions[0]), ["path", "hash"]);
    assert.equal(instructions[0].path, "AGENTS.md");
    assert.match(instructions[0].hash, /^[a-f0-9]{64}$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("one task crosses providers and returns to its own native session with only missing turns", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-handoff-")),
    store = new Store(":memory:");
  try {
    await writeFile(join(root, "AGENTS.md"), "Preserve tests.");
    const first = {
      id: "one",
      runner: "runner",
      provider: "codex",
      mode: "read-only",
      prompt: "Implement the fixture feature",
      files: [
        {
          id: "12345678-1234-1234-1234-123456789abc",
          name: "reference.png",
          mime: "image/png",
          size: 80,
          sha256: "f".repeat(64),
        },
      ],
    };
    store.add(first);
    store.status("one", "completed", "codex-session");
    store.event("one", {
      type: "message",
      text: "Implemented part A; test B pending.",
    });
    const second = {
      ...first,
      id: "two",
      provider: "claude",
      previous: "one",
      prompt: "Finish test B",
    };
    store.add(second);
    const handoff = await prepareTurn(store, second, root);
    assert.equal(handoff.nativeId, null);
    assert.equal(handoff.context.attachments[0].name, "reference.png");
    assert.match(handoff.context.attachments[0].path, /\.brain\/uploads/);
    assert.equal(handoff.context.conversationId, "one");
    assert(handoff.prompt.includes("Implemented part A"));
    assert.ok(handoff.context.instructions.some((file) => file.path === "AGENTS.md"));
    store.status("two", "completed", "claude-session");
    store.event("two", { type: "message", text: "Test B passed." });
    const third = {
      ...first,
      id: "three",
      provider: "antigravity",
      previous: "two",
      prompt: "Review the changes",
    };
    store.add(third);
    store.status("three", "completed", "agy-session");
    store.event("three", {
      type: "message",
      text: "Reviewed, ready for deployment gate.",
    });
    const fourth = {
      ...first,
      id: "four",
      previous: "three",
      prompt: "Continue from review",
    };
    store.add(fourth);
    const resumed = await prepareTurn(store, fourth, root);
    assert.equal(resumed.nativeId, "codex-session");
    assert.deepEqual(
      resumed.context.history.map((r) => r.provider),
      ["claude", "antigravity"],
    );
    assert.equal(resumed.context.goal, first.prompt);
    assert.equal(resumed.context.conversationId, "one");
    const afterMigration = await prepareTurn(store, fourth, root, {
      nativeProfile: "kubernetes-owner",
    });
    assert.equal(afterMigration.nativeId, null);
    assert.equal(afterMigration.context.conversationId, "one");
    assert.match(afterMigration.prompt, /Implemented part A/);
    assert.match(afterMigration.prompt, /Reviewed, ready for deployment gate/);
    assert.throws(
      () => store.add({ ...fourth, id: "racing-client" }),
      /changed in another client/,
    );
    assert.equal(store.task("four").conversationId, "one");
    store.status("four", "completed", "codex-session");
    const importTurn = {
      ...second,
      id: "import-claude",
      previous: "four",
      contextImport: true,
      files: [],
      prompt: "Import conversation context",
    };
    store.add(importTurn);
    const imported = await prepareTurn(store, importTurn, root);
    assert.equal(imported.nativeId, "claude-session");
    assert.match(imported.prompt, /Do not carry out tasks, call tools, or change files/);
    assert.deepEqual(imported.context.history.map((r) => r.provider), ["antigravity", "codex"]);
    store.status(importTurn.id, "completed", "claude-session");
    const followUp = { ...second, previous: importTurn.id, prompt: "Continue" };
    assert.equal((await prepareTurn(store, followUp, root)).nativeId, "claude-session");

  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
test("shared skills use metadata until requested and context cannot escape the selected workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-skills-")),
    outside = await mkdtemp(join(tmpdir(), "outside-"));
  try {
    const dir = join(root, ".agents/skills/verify-change");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "SKILL.md"),
      "---\nname: verify-change\ndescription: >\n  Verify the scoped change\n  with meaningful checks.\n---\nPRIVATE_LONG_SKILL_BODY_NOT_IN_CATALOG",
    );
    const catalog = await contextCatalog(root);
    assert.equal(catalog.skills[0].name, "verify-change");
    assert(!JSON.stringify(catalog).includes("PRIVATE_LONG_SKILL_BODY"));
    await writeFile(join(outside, "instructions.md"), "OUTSIDE");
    await symlink(join(outside, "instructions.md"), join(root, "AGENTS.md"));
    await assert.rejects(contextCatalog(root), /inside the selected workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("native resume receives changed shared skills and project instruction references without a provider switch", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-resume-catalog-")),
    shared = join(root, "shared"),
    store = new Store(":memory:");
  try {
    await writeFile(join(root, "AGENTS.md"), "Check the selected project.");
    const first = {
      id: "catalog-one",
      runner: "runner",
      provider: "codex",
      mode: "read-only",
      prompt: "Inspect the project",
    };
    store.add(first);
    store.status(first.id, "completed", "same-native-session");
    await mkdir(join(shared, "fresh-skill"), { recursive: true });
    await writeFile(
      join(shared, "fresh-skill", "SKILL.md"),
      "---\nname: fresh-skill\ndescription: A newly installed shared skill.\n---\nPRIVATE_SKILL_BODY",
    );
    const next = {
      ...first,
      id: "catalog-two",
      previous: first.id,
      prompt: "Continue",
    };
    store.add(next);
    const turn = await prepareTurn(store, next, root, {
      sharedSkillRoots: [shared],
    });
    assert.equal(turn.nativeId, "same-native-session");
    assert.match(turn.prompt, /fresh-skill/);
    assert.match(turn.prompt, /AGENTS.md/);
    assert.ok(!turn.prompt.includes("PRIVATE_SKILL_BODY"));
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("explicit recovery refreshes the checkpoint even when reusing the interrupted native session", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-recovery-")),
    store = new Store(":memory:");
  try {
    await writeFile(join(root, "AGENTS.md"), "Preserve external writes.");
    store.add({
      id: "original",
      runner: "runner",
      provider: "codex",
      mode: "full-access",
      prompt: "Original task",
    });
    store.status("original", "completed", "original-native");
    store.event("original", {
      type: "message",
      text: "Prior provider result must survive recovery",
    });
    store.add({
      id: "interrupted",
      previous: "original",
      runner: "runner",
      provider: "antigravity",
      mode: "full-access",
      prompt: "Review the fixture",
    });
    store.status("interrupted", "uncertain", "same-native");
    store.set("checkpoint:original", {
      version: 1,
      lastRun: { summary: "External write receipt is unverified" },
      next: ["Verify receipt before retry"],
    });
    const turn = await prepareTurn(
      store,
      {
        id: "followup",
        previous: "interrupted",
        runner: "runner",
        provider: "antigravity",
        mode: "full-access",
        recover: true,
        prompt: "Continue please",
      },
      root,
    );
    assert.equal(turn.nativeId, "same-native");
    assert.match(turn.prompt, /Prior provider result must survive recovery/);
    assert.match(turn.prompt, /External write receipt is unverified/);
    assert.match(turn.prompt, /Do not repeat unverified external writes/);
    assert.match(turn.prompt, /Continue please$/);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
