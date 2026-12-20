import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import {
  routingPolicy,
  savedPolicy,
  policyKey,
  nativeQuotaFailure,
  continueAfterQuota,
} from "../server/provider-routing.mjs";
function fixture() {
  const store = new Store(":memory:"),
    policy = routingPolicy({
      enabled: true,
      order: ["codex", "antigravity", "claude"],
    });
  const runner = {
    id: "r",
    owner: "o",
    providers: [{ id: "codex" }, { id: "claude" }, { id: "antigravity" }],
    inventory: {
      providers: Object.fromEntries(
        ["codex", "claude", "antigravity"].map((id) => [
          id,
          { account: { status: "signed-in" } },
        ]),
      ),
    },
  };
  const task = {
    id: "initial",
    owner: "o",
    runner: "r",
    provider: "codex",
    project: "repo",
    mode: "workspace-write",
    deploy: true,
    files: [{ id: "image" }],
    prompt: "Original task",
    routing: policy,
  };
  store.set(policyKey("o", "r"), policy);
  store.add(task);
  store.status(task.id, "failed", "native-codex");
  store.event(task.id, {
    type: "status",
    status: "failed",
    reason: "quota-exhausted",
    quotaConfirmed: true,
  });
  return { store, runner, task: store.task(task.id), policy };
}
test("confirmed quota advances one durable head in priority order without replaying or widening scope", () => {
  const { store, runner, task } = fixture();
  try {
    const next = continueAfterQuota(store, task, runner);
    assert.equal(next.provider, "antigravity");
    assert.equal(next.previous, task.id);
    for (const key of ["owner", "runner", "project", "mode", "deploy"])
      assert.equal(next[key], task[key]);
    assert.deepEqual(next.files, task.files);
    assert.equal(next.model, "");
    assert.deepEqual(next.routingTried, ["codex"]);
    assert.equal(next.nativeId, null);
    assert.equal(next.conversationId, task.id);
    assert.equal(continueAfterQuota(store, task, runner), null);
    store.status(next.id, "failed");
    store.event(next.id, {
      type: "status",
      status: "failed",
      reason: "quota-exhausted",
      quotaConfirmed: true,
    });
    const last = continueAfterQuota(store, store.task(next.id), runner);
    assert.equal(last.provider, "claude");
    store.status(last.id, "failed");
    store.event(last.id, {
      type: "status",
      status: "failed",
      reason: "quota-exhausted",
      quotaConfirmed: true,
    });
    assert.equal(continueAfterQuota(store, store.task(last.id), runner), null);
    assert.equal(store.tasks().length, 3);
  } finally {
    store.close();
  }
});
test("disabled, cancelled, uncertain, generic errors, unresolved approvals and other owners cannot auto-continue", () => {
  for (const kind of [
    "disabled",
    "cancelled",
    "uncertain",
    "generic",
    "approval",
    "foreign",
    "signed-out",
  ]) {
    const { store, runner, task } = fixture();
    try {
      if (kind === "disabled") store.set(policyKey("o", "r"), routingPolicy());
      if (kind === "cancelled")
        store.set("cancel:" + task.id, { requested: true });
      if (kind === "uncertain") store.status(task.id, "uncertain");
      if (kind === "generic")
        store.event(task.id, {
          type: "status",
          status: "failed",
          error: "quota mentioned by user",
        });
      if (kind === "approval")
        store.set("approval:pending", { taskId: task.id, status: "pending" });
      if (kind === "foreign") runner.owner = "other";
      if (kind === "signed-out")
        for (const p of Object.values(runner.inventory.providers))
          p.account.status = "signed-out";
      assert.equal(
        continueAfterQuota(store, store.task(task.id), runner),
        null,
        kind,
      );
      assert.equal(store.tasks().length, 1);
    } finally {
      store.close();
    }
  }
});
test("settings validate permutations and provider-specific models and do not mix tenant or runner settings", () => {
  const store = new Store(":memory:");
  try {
    assert.equal(savedPolicy(store, "a", "r").enabled, false);
    assert.equal(savedPolicy(store, "a", "r").models.codex, "gpt-6.2-sol");
    for (const value of [
      null,
      [],
      { order: ["codex", "codex", "claude"] },
      { order: ["codex", "unknown", "claude"] },
      { enabled: "true" },
      { models: { codex: "bad\nmodel" } },
    ])
      assert.throws(() => routingPolicy(value));
    store.set(policyKey("a", "r"), routingPolicy({ enabled: true }));
    assert.equal(savedPolicy(store, "b", "r").enabled, false);
    assert.equal(savedPolicy(store, "a", "different").enabled, false);
  } finally {
    store.close();
  }
});
test("only native structured quota errors qualify; timeouts, auth, and free text are never quota proof", () => {
  assert.equal(
    nativeQuotaFailure("codex", { codexErrorInfo: "usageLimitExceeded" })
      .quotaConfirmed,
    true,
  );
  assert.equal(
    nativeQuotaFailure("claude", { code: "rate_limit_error" }).quotaConfirmed,
    true,
  );
  assert.equal(
    nativeQuotaFailure("antigravity", { code: "QUOTA_EXHAUSTED" })
      .quotaConfirmed,
    true,
  );
  for (const e of [
    { message: "quota exhausted" },
    { code: 429 },
    { code: "authentication_error" },
    {},
  ])
    assert.deepEqual(nativeQuotaFailure("codex", e), {});
});
