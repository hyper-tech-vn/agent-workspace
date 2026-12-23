import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  realpath,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Projects, git } from "../server/projects.mjs";
import { Store } from "../server/store.mjs";
import { upstreamRevision, workspaceRevision } from "../server/task-context.mjs";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "brain-project-")),
    source = join(root, "source"),
    origin = join(root, "origin.git");
  await mkdir(source);
  execFileSync("git", ["init", "-b", "main", source]);
  for (const [key, value] of [
    ["user.name", "Fixture"],
    ["user.email", "fixture@localhost"],
  ])
    await git(source, ["config", key, value]);
  await writeFile(join(source, "README.md"), "base\n");
  await git(source, ["add", "."]);
  await git(source, ["commit", "-m", "base"]);
  execFileSync("git", ["clone", "--bare", source, origin], { stdio: "ignore" });
  await git(source, ["remote", "add", "origin", origin]);
  await git(source, ["switch", "-c", "existing-feature"]);
  await writeFile(join(source, "unrelated.txt"), "preserve me");
  const store = new Store(join(root, "runner.sqlite")),
    projects = new Projects(
      {
        workspaces: join(root, "workspace"),
        projects: [{ id: "demo", path: source, name: "Demo" }],
      },
      store,
    );
  return {
    root,
    source,
    store,
    projects,
    cleanup: async () => {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
test("imports existing feature without modifying it and exposes a main worktree in workspace", async () => {
  const f = await fixture();
  try {
    const list = await f.projects.list();
    assert.equal(list[0].worktrees.filter((w) => w.kind === "main").length, 1);
    assert.equal(
      await git(f.source, ["branch", "--show-current"]),
      "existing-feature",
    );
    assert.match(
      await git(f.source, ["status", "--porcelain"]),
      /unrelated.txt/,
    );
    assert.equal(
      await realpath(join(f.root, "workspace/demo/main")),
      (await f.projects.selected("demo", "main")).cwd,
    );
    assert.equal(
      list[0].worktrees.find((w) => w.branch === "existing-feature").protected,
      true,
    );
  } finally {
    await f.cleanup();
  }
});
test("continuations compare upstream without changing edits and new features use published base", async () => {
  const f = await fixture();
  try {
    const original = await f.projects.workspace({ id: randomUUID(), project: "demo" });
    const start = await git(original.cwd, ["rev-parse", "HEAD"]);
    const publish = join(f.root, "publish");
    execFileSync("git", ["clone", join(f.root, "origin.git"), publish], { stdio: "ignore" });
    await writeFile(join(publish, "README.md"), "released source\n");
    await git(publish, ["add", "README.md"]);
    await git(publish, ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-m", "release"]);
    await git(publish, ["push", "origin", "main"]);
    const published = await git(publish, ["rev-parse", "HEAD"]);
    await writeFile(join(original.cwd, "README.md"), "work in progress\n");
    const before = workspaceRevision(original.cwd);
    assert.notEqual(before.fingerprint, null);
    assert.equal((await upstreamRevision(original.cwd, {})).head, published);
    assert.deepEqual(workspaceRevision(original.cwd), before);
    const next = await f.projects.workspace({ id: randomUUID(), project: "demo" });
    assert.equal(await git(next.cwd, ["rev-parse", "HEAD"]), published);
    assert.equal((await upstreamRevision(original.cwd, {})).behind, 1);
    assert.equal(await git(original.cwd, ["rev-parse", "HEAD"]), start);
  } finally {
    await f.cleanup();
  }
});
test("normal GitHub merge accepts a PR with no configured checks only after syncing upstream", async () => {
  const f = await fixture();
  const originalPath = process.env.PATH;
  try {
    const id = randomUUID();
    const feature = await f.projects.workspace({ id, project: "demo" });
    const main = (await f.projects.selected("demo", "main")).cwd;
    await writeFile(join(main, "upstream.txt"), "new upstream\n");
    await git(main, ["add", "upstream.txt"]);
    await git(main, ["commit", "-m", "upstream"]);
    await git(main, ["push", "origin", "main"]);

    await writeFile(join(f.root, "gh"), `#!/bin/sh
case "$1 $2" in
  "pr view")
    printf '{"number":1,"headRefName":"%s","baseRefName":"main","state":"OPEN","headRefOid":"%s","statusCheckRollup":[]}\\n' "$(git branch --show-current)" "$(git rev-parse HEAD)"
    ;;
  "pr merge")
    [ "$4" = "--merge" ] && [ "$5" = "--match-head-commit" ] && [ "$6" = "$(git rev-parse HEAD)" ] || exit 1
    git push origin HEAD:main
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    process.env.PATH = f.root + ":" + originalPath;
    const old = await f.projects.plan("demo", id, "merge-pr");
    await assert.rejects(f.projects.apply(old.id), /behind the latest origin\/main/);
    const sync = await f.projects.plan("demo", id, "merge-main");
    await f.projects.apply(sync.id);
    await writeFile(join(feature.cwd, "feature.txt"), "feature\n");
    await git(feature.cwd, ["add", "feature.txt"]);
    await git(feature.cwd, ["commit", "-m", "feature"]);
    const ready = await f.projects.plan("demo", id, "merge-pr");
    await f.projects.apply(ready.id);
    assert.equal(await git(main, ["rev-parse", "HEAD"]), await git(feature.cwd, ["rev-parse", "HEAD"]));
  } finally {
    process.env.PATH = originalPath;
    await f.cleanup();
  }
});
test("task edits use a distinct feature worktree; browser refuses secrets and symlink escapes", async () => {
  const f = await fixture();
  try {
    const id = randomUUID();
    f.store.add({
      id,
      project: "demo",
      provider: "codex",
      runner: "fixture",
      mode: "workspace-write",
      prompt: "test",
    });
    const task = f.store.task(id),
      w = await f.projects.workspace(task);
    assert.equal(w.branch, "brain/" + id);
    assert.notEqual(w.cwd, (await f.projects.selected("demo", "main")).cwd);
    await writeFile(join(w.cwd, ".env"), "fixture-private");
    await assert.rejects(f.projects.browse("demo", id, ".env"));
    await symlink(join(w.cwd, ".env"), join(w.cwd, "innocent.txt"));
    await assert.rejects(
      f.projects.browse("demo", id, "innocent.txt"),
      /Private/,
    );
    await symlink(f.source, join(w.cwd, "outside"));
    await assert.rejects(
      f.projects.browse("demo", id, "outside/README.md"),
      /outside/,
    );
    assert.equal(
      (await f.projects.browse("demo", id, "README.md")).text,
      "base\n",
    );
    await assert.rejects(
      f.projects.plan("demo", "main", "push-feature"),
      /feature/,
    );
    assert.ok(
      (await f.projects.browse("demo", id)).entries.every(
        (e) => e.name !== ".env",
      ),
    );
  } finally {
    await f.cleanup();
  }
});
test("Git plans reject dirty changes and refuse cleanup for active/unmerged/imported worktrees", async () => {
  const f = await fixture();
  try {
    const id = randomUUID();
    f.store.add({
      id,
      project: "demo",
      provider: "codex",
      runner: "fixture",
      mode: "workspace-write",
      prompt: "test",
    });
    const w = await f.projects.workspace(f.store.task(id));
    await writeFile(join(w.cwd, "change.txt"), "change");
    f.store.status(id, "completed");
    await assert.rejects(f.projects.plan("demo", id, "push-feature"), /local/);
    await git(w.cwd, ["add", "change.txt"]);
    await git(w.cwd, ["commit", "-m", "feature"]);
    f.store.status(id, "running");
    await assert.rejects(f.projects.plan("demo", id, "cleanup"), /active/);
    f.store.status(id, "completed");
    const unmerged = await f.projects.plan("demo", id, "cleanup");
    await assert.rejects(f.projects.apply(unmerged.id), /stopped/);
    assert.equal(await git(w.cwd, ["branch", "--show-current"]), w.branch);
  } finally {
    await f.cleanup();
  }
});

test("pushes only the feature, merges main into it, and cleans only an exact merged feature", async () => {
  const f = await fixture();
  try {
    const id = randomUUID();
    f.store.add({
      id,
      project: "demo",
      provider: "codex",
      runner: "fixture",
      mode: "workspace-write",
      prompt: "feature",
    });
    const w = await f.projects.workspace(f.store.task(id));
    f.store.status(id, "completed");
    const main = (await f.projects.selected("demo", "main")).cwd;
    await writeFile(join(w.cwd, "feature.txt"), "feature\n");
    await git(w.cwd, ["add", "feature.txt"]);
    await git(w.cwd, ["commit", "-m", "feature"]);
    const push = await f.projects.plan("demo", id, "push-feature");
    await f.projects.apply(push.id);
    assert.equal(
      await git(w.cwd, ["rev-parse", "origin/" + w.branch]),
      await git(w.cwd, ["rev-parse", "HEAD"]),
    );
    await assert.rejects(f.projects.apply(push.id), /consumed/);
    await writeFile(join(main, "upstream.txt"), "main\n");
    await git(main, ["add", "upstream.txt"]);
    await git(main, ["commit", "-m", "upstream"]);
    await git(main, ["push", "origin", "main"]);
    const merge = await f.projects.plan("demo", id, "merge-main");
    await f.projects.apply(merge.id);
    assert.equal(
      (await f.projects.browse("demo", id, "upstream.txt")).text,
      "main\n",
    );
    await git(main, ["merge", "--no-edit", w.branch]);
    await git(main, ["push", "origin", "main"]);
    const cleanup = await f.projects.plan("demo", id, "cleanup");
    await f.projects.apply(cleanup.id);
    assert.equal(
      (await f.projects.list())[0].worktrees.some((x) => x.id === id),
      false,
    );
    await assert.rejects(
      git(main, ["rev-parse", "--verify", "refs/heads/" + w.branch]),
    );
    assert.equal(await git(main, ["branch", "--show-current"]), "main");
    assert.match(
      await git(f.source, ["status", "--porcelain"]),
      /unrelated.txt/,
    );
  } finally {
    await f.cleanup();
  }
});

test("stale plans and tasks started after review prevent Git mutations", async () => {
  const f = await fixture();
  try {
    const id = randomUUID();
    f.store.add({
      id,
      project: "demo",
      provider: "codex",
      runner: "fixture",
      mode: "workspace-write",
      prompt: "feature",
    });
    const w = await f.projects.workspace(f.store.task(id));
    f.store.status(id, "completed");
    const stale = await f.projects.plan("demo", id, "push-feature");
    await writeFile(join(w.cwd, "changed.txt"), "keep\n");
    await assert.rejects(f.projects.apply(stale.id), /state changed/);
    await git(w.cwd, ["add", "changed.txt"]);
    await git(w.cwd, ["commit", "-m", "changed"]);
    const plan = await f.projects.plan("demo", id, "push-feature");
    f.store.add({
      id: randomUUID(),
      previous: id,
      project: "demo",
      provider: "codex",
      runner: "fixture",
      mode: "workspace-write",
      prompt: "continue",
    });
    await assert.rejects(f.projects.apply(plan.id), /active task/);
    await assert.rejects(
      git(w.cwd, ["rev-parse", "--verify", "refs/remotes/origin/" + w.branch]),
    );
  } finally {
    await f.cleanup();
  }
});

test("squash-merged cleanup verifies exact PR head and preserves main and remote feature", async () => {
  const f = await fixture();
  const previousPath = process.env.PATH;
  try {
    const id = randomUUID();
    f.store.add({
      id,
      project: "demo",
      provider: "codex",
      runner: "fixture",
      mode: "workspace-write",
      prompt: "feature",
    });
    const w = await f.projects.workspace(f.store.task(id));
    f.store.status(id, "completed");
    await writeFile(join(w.cwd, "squashed.txt"), "result\n");
    await git(w.cwd, ["add", "squashed.txt"]);
    await git(w.cwd, ["commit", "-m", "feature"]);
    await git(w.cwd, ["push", "origin", w.branch]);
    const head = await git(w.cwd, ["rev-parse", "HEAD"]);
    const main = (await f.projects.selected("demo", "main")).cwd;
    await git(main, ["merge", "--squash", w.branch]);
    await git(main, ["commit", "-m", "squash feature"]);
    await git(main, ["push", "origin", "main"]);
    const bin = join(f.root, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "gh"),
      '#!/bin/sh\nprintf \'%s\\n\' \'{"state":"MERGED","baseRefName":"main","headRefOid":"' +
        head +
        "\"}'\n",
      { mode: 0o700 },
    );
    process.env.PATH = bin + ":" + previousPath;
    const plan = await f.projects.plan("demo", id, "cleanup");
    await f.projects.apply(plan.id);
    assert.equal(await git(main, ["rev-parse", "origin/" + w.branch]), head);
    assert.equal(
      (await f.projects.browse("demo", "main", "squashed.txt")).text,
      "result\n",
    );
  } finally {
    process.env.PATH = previousPath;
    await f.cleanup();
  }
});

test("one conversation opens distinct repository features without replacing its primary workspace", async () => {
  const f = await fixture();
  try {
    const second = join(f.root, "second");
    execFileSync("git", ["clone", join(f.root, "origin.git"), second], {
      stdio: "ignore",
    });
    f.projects.projects.push({ id: "second", path: second });
    const id = randomUUID(),
      task = {
        id,
        conversationId: id,
        project: "demo",
        mode: "workspace-write",
      };
    const primary = await f.projects.workspace(task),
      related = await f.projects.workspace({ ...task, project: "second" });
    assert.notEqual(primary.cwd, related.cwd);
    assert.equal(primary.branch, related.branch);
    assert.equal(f.store.get("workspace:" + id).project, "demo");
    assert.deepEqual(await f.projects.workspace(task), primary);
    assert.deepEqual(
      await f.projects.workspace({ ...task, project: "second" }),
      related,
    );
    assert.equal((await f.projects.selected("demo", "main")).kind, "main");
    assert.equal((await f.projects.selected("second", "main")).kind, "main");
  } finally {
    await f.cleanup();
  }
});

test("protected main folder tracks the configured base; feature operations never target a different main branch", async () => {
  const f = await fixture();
  try {
    const branch = "release/stable";
    await git(f.source, ["branch", branch, "main"]);
    await git(f.source, ["push", "origin", branch]);
    await git(f.source, [
      "worktree",
      "add",
      join(f.root, "original-main"),
      "main",
    ]);
    f.projects.projects[0].baseBranch = branch;
    const list = await f.projects.list();
    assert.equal(
      list[0].worktrees.find((w) => w.kind === "main").branch,
      branch,
    );
    assert.equal(
      list[0].worktrees.find((w) => w.branch === "main").kind,
      "feature",
    );
    const id = randomUUID(),
      w = await f.projects.workspace({
        id,
        project: "demo",
        mode: "workspace-write",
      });
    const beforeMain = await git(f.source, ["rev-parse", "main"]),
      main = await f.projects.selected("demo", "main");
    await writeFile(join(main.cwd, "stable.txt"), "stable");
    await git(main.cwd, ["add", "stable.txt"]);
    await git(main.cwd, ["commit", "-m", "stable"]);
    await git(main.cwd, ["push", "origin", branch]);
    const plan = await f.projects.plan("demo", id, "merge-main");
    await f.projects.apply(plan.id);
    assert.equal(
      (await f.projects.browse("demo", id, "stable.txt")).text,
      "stable",
    );
    assert.equal(await git(f.source, ["rev-parse", "main"]), beforeMain);
    assert.equal(await git(main.cwd, ["branch", "--show-current"]), branch);
    assert.notEqual(w.cwd, main.cwd);
  } finally {
    await f.cleanup();
  }
});

test("empty and read-only repositories remain visible and cannot silently become edit workspaces", async () => {
  const f = await fixture();
  try {
    f.projects.projects[0].readOnly = true;
    for (const mode of ["workspace-write", "full-access"])
      await assert.rejects(
        f.projects.workspace({
          id: randomUUID(),
          project: "demo",
          mode,
        }),
        /read-only/,
      );
    await assert.rejects(
      f.projects.plan("demo", "main", "sync-main"),
      /read-only/,
    );
    f.projects.projects[0].empty = true;
    assert.deepEqual((await f.projects.list())[0].worktrees, []);
    await assert.rejects(f.projects.selected("demo", "main"), /empty/);
  } finally {
    await f.cleanup();
  }
});
