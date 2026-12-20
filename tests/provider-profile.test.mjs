import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  publicProfile,
  publicInventory,
  codexAccount,
  claudeAccount,
  antigravityAccount,
  ProfileSync,
} from "../server/provider-profile.mjs";
import { sharedSkills } from "../server/shared-skills.mjs";
const fixture = (email = "first@example.test") => ({
  observedAt: 10,
  account: { status: "signed-in", email },
  skills: { status: "available", items: [] },
  tools: { status: "available", items: [] },
});
test("native identity is backend-specific and never infers email for an API key", () => {
  assert.equal(
    codexAccount({ account: { type: "apiKey", email: "old@example.test" } })
      .email,
    null,
  );
  assert.equal(codexAccount({ account: null }).status, "signed-out");
  assert.equal(
    claudeAccount({ loggedIn: false, email: "old@example.test" }).status,
    "signed-out",
  );
  assert.equal(
    antigravityAccount("Signed in as active@example.test (Google OAuth).", 0)
      .email,
    "active@example.test",
  );
  assert.equal(
    antigravityAccount("Signed in as old@example.test (Google OAuth).", 1)
      .email,
    null,
  );
});
test("allowlisted metadata drops credential-bearing config, errors, URLs and unknown fields", () => {
  const raw = {
    ...fixture(),
    token: "DO_NOT_RETURN",
    account: { ...fixture().account, accessToken: "DO_NOT_RETURN" },
    tools: {
      status: "partial",
      items: [
        {
          name: "reports",
          status: "connected",
          config: { url: "https://example.test/?token=DO_NOT_RETURN" },
          env: { TOKEN: "DO_NOT_RETURN" },
          error: "DO_NOT_RETURN",
          tools: ["read_report"],
        },
      ],
    },
  };
  const clean = publicInventory({
    providers: { codex: raw, foreign: raw },
    token: "DO_NOT_RETURN",
  });
  assert.equal(clean.providers.codex.tools.items[0].name, "reports");
  assert.equal(clean.providers.codex.tools.items[0].tools[0], "read_report");
  assert.ok(!JSON.stringify(clean).includes("DO_NOT_RETURN"));
  assert.ok(!clean.providers.foreign);
  assert.equal(
    publicProfile({
      ...fixture(),
      account: { status: "signed-out", email: "old@example.test" },
    }).account.email,
    null,
  );
});
test("refresh coalesces, replaces switched accounts, removed skills and failed observations", async () => {
  let calls = 0,
    fail = false,
    current = fixture();
  const sync = new ProfileSync(async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 5));
    if (fail) throw Error("private error");
    return publicProfile(current);
  });
  await Promise.all([
    sync.refresh(["codex"], "."),
    sync.refresh(["codex"], "."),
  ]);
  assert.equal(calls, 1);
  current = {
    ...fixture("second@example.test"),
    skills: { status: "available", items: [{ name: "new-skill" }] },
  };
  await sync.refresh(["codex"], ".");
  assert.equal(
    sync.snapshot.providers.codex.account.email,
    "second@example.test",
  );
  fail = true;
  await sync.refresh(["codex"], ".");
  assert.equal(sync.snapshot.providers.codex.account.status, "unavailable");
  assert.equal(sync.snapshot.providers.codex.account.email, null);
  assert.deepEqual(sync.snapshot.providers.codex.skills.items, []);
});
test("shared skill updates are read from generic roots and external symlink escapes are excluded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workspace-skill-sync-"));
  try {
    const root = join(dir, "profile"),
      project = join(dir, "project");
    await mkdir(join(root, "reports"), { recursive: true });
    await mkdir(project);
    const file = join(root, "reports", "SKILL.md");
    await writeFile(
      file,
      "---\nname: reports\ndescription: First version\n---\nRead reports.",
    );
    const a = await sharedSkills(project, [root]);
    assert.equal(a.items.length, 1);
    await writeFile(
      file,
      "---\nname: reports\ndescription: Updated version\n---\nRead updated reports.",
    );
    const b = await sharedSkills(project, [root]);
    assert.notEqual(a.items[0].hash, b.items[0].hash);
    assert.equal(b.items[0].description, "Updated version");
    await mkdir(join(root, "escape"));
    await writeFile(join(dir, "private"), "DO_NOT_RETURN");
    await symlink(join(dir, "private"), join(root, "escape", "SKILL.md"));
    const safe = await sharedSkills(project, [root]);
    assert.equal(safe.errors, 1);
    assert.ok(!JSON.stringify(safe).includes("DO_NOT_RETURN"));
    await rm(join(root, "reports"), { recursive: true });
    assert.equal((await sharedSkills(project, [root])).items.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bounded discovery marks truncated catalogs partial rather than pretending completeness", () => {
  const p = publicProfile({
    ...fixture(),
    skills: {
      status: "available",
      items: Array.from({ length: 90 }, (_, i) => ({ name: "skill-" + i })),
    },
  });
  assert.equal(p.skills.status, "partial");
  assert.equal(p.skills.items.length, 80);
});

test("runtime and deployment examples contain no organization-specific account, domain or host dependency", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  async function inspect(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await inspect(path);
      else {
        const source = await readFile(path, "utf8");
        assert.doesNotMatch(
          source,
          /hyper-tech\.vn|erp-hypertech|\/Users\/anthony|cs-turbo-|hypertech-2/i,
          path,
        );
      }
    }
  }
  for (const dir of ["server", "public", "deploy"]) await inspect(dir);
});
