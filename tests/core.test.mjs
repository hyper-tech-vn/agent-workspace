import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/store.mjs";
import { invocation, project } from "../server/providers.mjs";

test("dispatch IDs and sequenced events survive restart; unfinished tasks become uncertain without replay", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-test-")),
    path = join(root, "state.sqlite");
  let store = new Store(path);
  try {
    const task = { id: "task", provider: "codex", prompt: "fixture" };
    assert(store.add(task));
    assert(!store.add(task));
    store.status(task.id, "running");
    store.event(task.id, { type: "delta", text: "hello" });
    store.close();
    store = new Store(path);
    store.interrupt();
    assert.equal(store.task(task.id).status, "uncertain");
    assert.equal(store.tasks().length, 1);
    assert.equal(store.taskEvents(task.id)[0].event.text, "hello");
    assert.equal(store.taskEvents(task.id).at(-1).event.status, "uncertain");
    const row = {
      seq: 1,
      taskId: "task",
      event: { type: "status", status: "completed", nativeId: "native" },
    };
    assert(store.receive("runner", row));
    assert(!store.receive("runner", row));
    assert.equal(store.task("task").nativeId, "native");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("provider permissions are explicit and never bypass native approval or sandbox", () => {
  for (const provider of ["codex", "claude", "antigravity"])
    for (const mode of ["read-only", "workspace-write"]) {
      const command = invocation({ provider, mode, prompt: "fixture" });
      assert(!command.args.some((arg) => arg.includes("dangerously")));
      if (provider === "codex") {
        assert(command.args.includes(mode));
        assert(command.args.includes("gpt-6.2-sol"));
      }
      if (provider === "claude")
        assert(
          command.args.includes(mode === "read-only" ? "plan" : "acceptEdits"),
        );
      if (provider === "antigravity")
        assert(command.args.includes("--sandbox"));
    }
  assert.throws(() => invocation({ provider: "unknown" }));
});
test("stream projections keep native session IDs, text and errors without exposing initialization payloads", () => {
  assert.deepEqual(
    project("codex", { type: "thread.started", thread_id: "a" }),
    [{ type: "native", id: "a" }],
  );
  assert.deepEqual(
    project("claude", {
      type: "system",
      session_id: "b",
      private_config: "SECRET",
    }),
    [{ type: "native", id: "b" }],
  );
  assert.deepEqual(
    project("antigravity", {
      event: "step_update",
      step_update: { step_type: "agent_response", text_delta: "hello" },
    }),
    [{ type: "delta", text: "hello" }],
  );
  assert.deepEqual(
    project("antigravity", {
      event: "step_update",
      step_update: { step_type: "thinking", text_delta: "PRIVATE_REASONING" },
    }),
    [],
  );
  assert.equal(
    project("claude", {
      type: "result",
      is_error: true,
      result: "Login expired",
    }).some((e) => e.type === "error"),
    true,
  );
  assert(
    project("antigravity", {
      event: "result",
      result: { status: "SUCCESS", response: "" },
    }).some((e) => e.type === "error"),
  );
});
