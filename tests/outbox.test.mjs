import { test } from "node:test";
import assert from "node:assert/strict";
import { saveOutbox, readOutbox, clearOutbox } from "../public/recovery.js";
test("pending delivery retains the exact id and intent and is scoped to the signed-in owner", () => {
  const previous = globalThis.localStorage,
    values = new Map();
  globalThis.localStorage = {
    getItem: (k) => values.get(k) || null,
    setItem: (k, v) => values.set(k, String(v)),
    removeItem: (k) => values.delete(k),
  };
  try {
    const request = {
      id: "same-id",
      prompt: "continue",
      runner: "runner",
      provider: "codex",
      deploy: true,
      files: ["file-id"],
      previous: "prior",
    };
    saveOutbox("owner-a", request);
    assert.deepEqual(readOutbox("owner-a").request, request);
    assert.equal(readOutbox("owner-b"), null);
    assert.equal(values.get("workspace.pending"), "same-id");
    clearOutbox();
    assert.equal(readOutbox("owner-a"), null);
  } finally {
    globalThis.localStorage = previous;
  }
});
