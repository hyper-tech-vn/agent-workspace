import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Files, artifactBytes, mediaType } from "../server/files.mjs";
import { Store } from "../server/store.mjs";
import { ApprovalQueue } from "../server/approvals.mjs";
test("uploads are idempotent, reject cross-owner races, and do not inline SVG", async () => {
  const root = await mkdtemp(join(tmpdir(), "brain-files-")),
    store = new Store(":memory:"),
    files = new Files(join(root, "files"), store),
    id = randomUUID();
  try {
    await assert.rejects(
      files.put("owner-a", randomUUID(), ".npmrc", Buffer.from("private")),
      /credential/,
    );
    const bytes = Buffer.from('<svg onload="alert(1)"/>');
    const results = await Promise.allSettled([
      files.put("owner-a", id, "image.svg", bytes),
      files.put("owner-b", id, "image.svg", bytes),
    ]);
    assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
    const meta = await files.put("owner-a", id, "image.svg", bytes);
    assert.equal(meta.mime, "application/octet-stream");
    assert.equal(
      (await files.data("owner-a", id)).body.toString(),
      bytes.toString(),
    );
    assert.throws(() => files.get("owner-b", id), /not found/);
    await assert.rejects(
      files.put("owner-a", id, "image.svg", Buffer.from("changed")),
      /different content/,
    );
    assert.equal(
      mediaType(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
      "image/png",
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
test("artifact publication refuses secrets, outside files and secret aliases", async () => {
  const root = await mkdtemp(join(tmpdir(), "brain-artifact-"));
  try {
    await writeFile(join(root, ".env"), "private");
    await symlink(join(root, ".env"), join(root, "public.txt"));
    await assert.rejects(artifactBytes(root, ".env"), /Private/);
    await assert.rejects(artifactBytes(root, "public.txt"), /Private/);
    await writeFile(join(root, "result.txt"), "result");
    assert.equal(
      (await artifactBytes(root, "result.txt")).data.toString(),
      "result",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("approval decisions persist, can be answered once, and are consumed before continuation", async () => {
  const store = new Store(":memory:"),
    events = [],
    controller = new AbortController(),
    queue = new ApprovalQueue(
      store,
      "task",
      (e) => events.push(e),
      controller.signal,
    );
  try {
    const waiting = queue.ask({
      title: "Exact action",
      choices: ["allow-once", "deny"],
    });
    const entry = events.find((e) => e.type === "approval");
    assert.equal(store.get("approval:" + entry.id).status, "pending");
    assert.equal(store.decide("approval:" + entry.id, { allow: true }), true);
    assert.equal(store.decide("approval:" + entry.id, { allow: false }), false);
    assert.equal((await waiting).allow, true);
    assert.equal(store.get("approval:" + entry.id).status, "consumed");
    assert.ok(events.some((e) => e.type === "approval-resolved"));
    const cancelled = queue.ask({ title: "Cancelled" });
    controller.abort();
    await assert.rejects(cancelled, /cancelled/);
  } finally {
    store.close();
  }
});
