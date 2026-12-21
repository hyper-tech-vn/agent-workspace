import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Projects, git } from "../server/projects.mjs";
import { Store } from "../server/store.mjs";
import { workspaceDiff } from "../server/workspace-diff.mjs";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "brain-diff-")),
    source = join(root, "source");
  await mkdir(source);
  execFileSync("git", ["init", "-b", "main", source], { stdio: "ignore" });
  await git(source, ["config", "user.name", "Fixture"]);
  await git(source, ["config", "user.email", "fixture@localhost"]);
  await writeFile(join(source, "README.md"), "base\n");
  await writeFile(join(source, ".env"), "PRIVATE_FIXTURE\n");
  await git(source, ["add", "."]);
  await git(source, ["commit", "-m", "base"]);
  await git(source, ["switch", "-c", "feature"]);
  const store = new Store(join(root, "runner.sqlite"));
  const projects = new Projects(
    {
      workspaces: join(root, "workspace"),
      projects: [{ id: "demo", path: source }],
    },
    store,
  );
  const entries = await projects.list(),
    worktree = entries[0].worktrees.find((w) => w.branch === "feature").id;
  return {
    root,
    source,
    projects,
    worktree,
    cleanup: async () => {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
test("read-only diffs distinguish committed branch, index, worktree and untracked changes", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.source, "README.md"), "base\nfeature\n");
    await git(f.source, ["add", "README.md"]);
    await git(f.source, ["commit", "-m", "feature"]);
    await writeFile(join(f.source, "README.md"), "base\nfeature\nstaged\n");
    await git(f.source, ["add", "README.md"]);
    await writeFile(
      join(f.source, "README.md"),
      "base\nfeature\nstaged\nunstaged\n",
    );
    await writeFile(join(f.source, "new.txt"), "new text\n");
    const before = await git(f.source, ["status", "--porcelain=v1"]);
    const branch = await workspaceDiff(f.projects, "demo", f.worktree, {
      scope: "branch",
      path: "README.md",
    });
    assert.match(branch.text, /\+feature/);
    assert.doesNotMatch(branch.text, /staged/);
    const all = await workspaceDiff(f.projects, "demo", f.worktree, {
      scope: "all",
      path: "README.md",
    });
    assert.match(all.text, /\+feature/);
    assert.match(all.text, /\+staged/);
    assert.match(all.text, /\+unstaged/);
    const staged = await workspaceDiff(f.projects, "demo", f.worktree, {
      scope: "staged",
      path: "README.md",
    });
    assert.match(staged.text, /\+staged/);
    assert.doesNotMatch(staged.text, /\+unstaged/);
    const unstaged = await workspaceDiff(f.projects, "demo", f.worktree, {
      scope: "unstaged",
      path: "README.md",
    });
    assert.match(unstaged.text, /\+unstaged/);
    const added = await workspaceDiff(f.projects, "demo", f.worktree, {
      scope: "unstaged",
      path: "new.txt",
    });
    assert.match(added.text, /\+new text/);
    assert.match(added.text, /@@ -0,0 \+1,1 @@/);
    assert.equal(added.files.find((f) => f.path === "new.txt").status, "?");
    assert.equal(await git(f.source, ["status", "--porcelain=v1"]), before);
  } finally {
    await f.cleanup();
  }
});
test("diff previews exclude private paths, symlinks and traversal even for tracked content", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.source, ".env"), "PRIVATE_CHANGED\n");
    await git(f.source, ["add", ".env"]);
    await writeFile(join(f.root, "outside.txt"), "OUTSIDE\n");
    await symlink(join(f.root, "outside.txt"), join(f.source, "leak.txt"));
    const listed = await workspaceDiff(f.projects, "demo", f.worktree, {
      scope: "staged",
    });
    assert.deepEqual(listed.files, []);
    for (const path of [".env", "../outside.txt", "leak.txt", "/etc/passwd"])
      await assert.rejects(
        workspaceDiff(f.projects, "demo", f.worktree, {
          scope: "staged",
          path,
        }),
      );
    await assert.rejects(
      workspaceDiff(f.projects, "demo", f.worktree, { scope: "--output=bad" }),
    );
    assert.ok(
      !(await workspaceDiff(f.projects, "demo", f.worktree)).files.some(
        (f) => f.path === "leak.txt",
      ),
    );
  } finally {
    await f.cleanup();
  }
});

test("deleted files and literal pathspec-looking names stay readable without external diff programs", async () => {
  const f = await fixture();
  try {
    await git(f.source, ["config", "diff.external", "false"]);
    await rm(join(f.source, "README.md"));
    const removed = await workspaceDiff(f.projects, "demo", f.worktree, {
      path: "README.md",
    });
    assert.match(removed.text, /-base/);
    const name = ":(glob)literal.txt";
    await writeFile(join(f.source, name), "one\n");
    await git(f.source, ["--literal-pathspecs", "add", "--", name]);
    await git(f.source, ["commit", "-m", "literal name"]);
    await writeFile(join(f.source, name), "two\n");
    const patch = await workspaceDiff(f.projects, "demo", f.worktree, {
      path: name,
    });
    assert.match(patch.text, /\+two/);
    assert.match(patch.text, /-one/);
  } finally {
    await f.cleanup();
  }
});

test("large tracked patches stop at the preview budget without mutating the worktree", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.source, "large.txt"), "old\n");
    await git(f.source, ["add", "large.txt"]);
    await git(f.source, ["commit", "-m", "large base"]);
    await writeFile(join(f.source, "large.txt"), "new line\n".repeat(50000));
    const before = await git(f.source, ["status", "--porcelain=v1"]);
    const result = await workspaceDiff(f.projects, "demo", f.worktree, {
      path: "large.txt",
    });
    assert.equal(result.truncated, true);
    assert.ok(result.text.length <= 256 * 1024);
    assert.equal(await git(f.source, ["status", "--porcelain=v1"]), before);
  } finally {
    await f.cleanup();
  }
});
