import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, cp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAssets } from "../server/assets.mjs";

test("a deployed module change versions the entire relative import graph and rejects stale revision URLs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "brain-assets-"));
  try {
    await cp(new URL("../public/", import.meta.url), dir, { recursive: true });
    const old = await loadAssets(dir);
    await writeFile(join(dir, "panels.js"), "export const repaired = true;");
    const fresh = await loadAssets(dir);
    assert.notEqual(old.revision, fresh.revision);
    const html = fresh.get("/");
    const appPath = String(html.body).match(/src="([^"]+app.js)"/)[1];
    assert.equal(html.immutable, false);
    assert.equal(fresh.get(appPath).immutable, true);
    const panelPath = new URL("./panels.js", "http://localhost" + appPath)
      .pathname;
    assert.equal(
      fresh.get(panelPath).body.toString(),
      "export const repaired = true;",
    );
    assert.equal(fresh.get("/assets/" + old.revision + "/panels.js"), null);
    assert.equal(fresh.get("/app.js").immutable, false);
    for (const path of [
      "/assets/" + fresh.revision + "/../server/hub.mjs",
      "/server/hub.mjs",
      "/index.html",
    ])
      assert.equal(fresh.get(path), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("every relative frontend module import is served under the same immutable revision", async () => {
  const assets = await loadAssets(
    new URL("../public/", import.meta.url).pathname,
  );
  const prefix = "/assets/" + assets.revision + "/";
  const pending = ["app.js"];
  const seen = new Set();
  while (pending.length) {
    const name = pending.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const asset = assets.get(prefix + name);
    assert.ok(asset, "missing module " + name);
    for (const match of asset.body
      .toString()
      .matchAll(/from\s+["']\.\/([^"']+)["']/g))
      pending.push(match[1]);
  }
  assert.ok(seen.size > 1);
});
