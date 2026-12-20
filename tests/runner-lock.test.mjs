import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, hostname } from "node:os";
import { acquireRunnerLock } from "../server/runner-lock.mjs";
test("a live runner owns its state exclusively; release and dead-process recovery preserve ownership", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-lock-"));
  try {
    const release = acquireRunnerLock(root);
    assert.throws(() => acquireRunnerLock(root), /already owns/);
    release();
    release();
    assert(!existsSync(join(root, "runner.lock")));
    writeFileSync(
      join(root, "runner.lock"),
      JSON.stringify({ host: hostname(), pid: 99999999, nonce: "dead" }),
    );
    const next = acquireRunnerLock(root);
    assert.throws(() => acquireRunnerLock(root), /already owns/);
    next();
    assert(!existsSync(join(root, "runner.lock.recovery")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
