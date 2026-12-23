import { editableMode } from "./permissions.mjs";
import {
  mkdir,
  realpath,
  readFile,
  readdir,
  lstat,
  writeFile,
  symlink,
} from "node:fs/promises";
import { resolve, join, relative, isAbsolute, basename } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
const exec = promisify(execFile);
export const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
export async function git(cwd, args, timeout = 60000) {
  const { stdout } = await exec(
    "git",
    ["--no-optional-locks", "-C", cwd, ...args],
    {
      timeout,
      maxBuffer: 512 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" },
    },
  );
  return stdout.trim();
}
export async function inside(root, path) {
  const base = await realpath(root),
    target = await realpath(resolve(base, path)),
    rel = relative(base, target);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel))
    throw Error("Path is outside the selected workspace");
  return target;
}
const secret =
  /(^|\/)(\.git|\.ssh|\.codex|\.claude|\.gemini|\.aws|\.azure|node_modules|\.brain)(\/|$)|(^|\/)(\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_rsa|id_ed25519|oauth_creds\.json|.*\.(?:pem|key)|credentials[^/]*|auth\.json|.*token.*\.json|secrets?\.(?:json|ya?ml))$/i;
export function visiblePath(path) {
  return !secret.test(path);
}
export class Projects {
  constructor(config, store, { taskId = null } = {}) {
    this.callerTask = taskId;
    this.config = config;
    this.store = store;
    this.root = resolve(config.workspaces);
    this.projects = config.projects || [];
    if (
      !Array.isArray(this.projects) ||
      this.projects.length > 200 ||
      new Set(this.projects.map((p) => p.id)).size !== this.projects.length
    )
      throw Error("Invalid trusted repository catalog");
    for (const p of this.projects)
      if (
        !idPattern.test(p.id) ||
        !isAbsolute(p.path) ||
        (p.baseBranch !== undefined &&
          !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(p.baseBranch))
      )
        throw Error("Invalid trusted project configuration");
  }
  project(id) {
    const p = this.projects.find((p) => p.id === id);
    if (!p) throw Error("Project is not configured on this runner");
    return p;
  }
  async initialize(id) {
    const p = this.project(id);
    if (p.kind === "folder") {
      if (await git(p.path, ["rev-parse", "--git-dir"]).catch(() => ""))
        throw Error(
          "Folder now belongs to Git. Reconnect its repository root before continuing; existing files were preserved.",
        );
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      this.root = await realpath(this.root);
      const source = await realpath(p.path),
        folder = join(this.root, id);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await this.alias(join(folder, "folder"), source);
      return { project: p, folder, repo: null, main: source, records: [] };
    }
    if (p.empty)
      throw Error(
        "Repository is empty; initialize its base branch through an explicit repository task first",
      );
    const base = p.baseBranch || "main";
    await git(p.path, ["check-ref-format", "--branch", base]);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    this.root = await realpath(this.root);
    const source = await realpath(p.path),
      folder = join(this.root, id),
      mainAlias = join(folder, "main");
    await mkdir(join(folder, "features"), { recursive: true, mode: 0o700 });
    let records = await this.records(source),
      mainRecord = records.find((w) => w.branch === base);
    if (records.filter((w) => w.branch === base).length > 1)
      throw Error(
        "Multiple main worktrees require review; all existing paths were preserved",
      );
    if (!mainRecord) {
      try {
        await git(source, ["rev-parse", "--verify", "refs/heads/" + base]);
      } catch {
        await git(source, ["fetch", "origin", base]);
        await git(source, ["branch", base, "FETCH_HEAD"]);
      }
      await git(source, ["worktree", "add", mainAlias, base]);
      records = await this.records(source);
      mainRecord = records.find((w) => w.branch === base);
    }
    if (!mainRecord) throw Error("Repository requires a main worktree");
    if (mainRecord.cwd !== mainAlias)
      await this.alias(mainAlias, mainRecord.cwd);
    for (const w of records)
      if (w.branch !== base) {
        const managed =
          w.cwd.startsWith(join(folder, "features") + "/") &&
          /^[0-9a-f-]{36}$/.test(basename(w.cwd));
        w.id = managed
          ? basename(w.cwd)
          : "imported-" +
            createHash("sha256").update(w.cwd).digest("hex").slice(0, 12);
        w.managed = managed;
        if (!managed) await this.alias(join(folder, "features", w.id), w.cwd);
      }
    return { project: p, folder, repo: source, main: mainRecord.cwd, records };
  }
  async records(source) {
    return (await git(source, ["worktree", "list", "--porcelain"]))
      .split("\n\n")
      .filter(Boolean)
      .map((block) => {
        const lines = block.split("\n");
        return {
          cwd: lines.find((x) => x.startsWith("worktree "))?.slice(9),
          branch:
            lines
              .find((x) => x.startsWith("branch "))
              ?.slice(7)
              .replace("refs/heads/", "") || "(detached)",
        };
      });
  }
  async alias(path, target) {
    try {
      const existing = await lstat(path);
      if ((await realpath(path)) !== (await realpath(target)))
        throw Error("Preserve existing workspace path: " + basename(path));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      await symlink(target, path, "dir");
    }
  }
  async workspace(task) {
    if (
      task.project &&
      this.project(task.project).readOnly &&
      editableMode(task.mode)
    )
      throw Error("Repository is configured read-only");
    const root = task.conversationId || task.id,
      key = "workspace:" + root + ":" + (task.project || "legacy"),
      prior = this.store.get("workspace:" + root),
      existing =
        this.store.get(key) ||
        (prior?.project === (task.project || "legacy") ? prior : null);
    if (existing) {
      if (existing.kind === "folder") {
        if (this.project(task.project).kind !== "folder")
          throw Error(
            "Folder became a Git repository; start a new conversation for its protected feature worktree",
          );
        await this.initialize(task.project);
      }
      return existing;
    }
    if (!task.project) {
      if (editableMode(task.mode)) {
        const branch = await git(this.config.legacyCwd, [
          "branch",
          "--show-current",
        ]).catch(() => null);
        if (branch === "main")
          throw Error(
            "Main is protected. Select the repository and start a feature conversation for edits",
          );
      }
      const value = {
        root,
        project: "legacy",
        cwd: this.config.legacyCwd,
        branch: null,
        kind: "legacy",
      };
      this.store.set("workspace:" + root, value);
      return value;
    }
    const p = await this.initialize(task.project);
    if (p.project.kind === "folder") {
      if (
        editableMode(task.mode) &&
        this.store
          .activeTasks()
          .some(
            (t) =>
              t.id !== task.id &&
              t.conversationId !== root &&
              editableMode(t.mode) &&
              (t.project === task.project ||
                this.store.get(
                  "workspace:" + t.conversationId + ":" + task.project,
                )),
          )
      )
        throw Error(
          "Another task is editing this shared folder; wait before starting concurrent edits",
        );
      const value = {
        root,
        project: task.project,
        cwd: p.main,
        branch: null,
        kind: "folder",
      };
      this.store.set(key, value);
      if (!prior || prior.project === task.project)
        this.store.set("workspace:" + root, value);
      return value;
    }
    const branch = "brain/" + root,
      cwd = join(p.folder, "features", root);
    await mkdir(join(p.folder, "features"), { recursive: true, mode: 0o700 });
    const base = p.project.baseBranch || "main";
    const upstream = "refs/remotes/origin/" + base;
    const fetched = await git(p.repo, [
      "fetch", "--no-tags", "--no-write-fetch-head", "origin",
      "refs/heads/" + base + ":" + upstream,
    ], 12000).then(() => true, () => false);
    await git(p.repo, [
      "worktree",
      "add",
      "-b",
      branch,
      cwd,
      fetched ? upstream : base,
    ]);
    const common = resolve(
        p.repo,
        await git(p.repo, ["rev-parse", "--git-common-dir"]),
      ),
      exclude = join(common, "info", "exclude");
    await mkdir(join(common, "info"), { recursive: true });
    const oldExclude = await readFile(exclude, "utf8").catch(() => "");
    if (!oldExclude.split("\n").includes(".brain/"))
      await writeFile(exclude, oldExclude + "\n.brain/\n", { mode: 0o600 });
    const value = { root, project: task.project, cwd, branch, kind: "feature" };
    this.store.set(key, value);
    if (!prior || prior.project === task.project)
      this.store.set("workspace:" + root, value);
    return value;
  }
  async list() {
    const result = [];
    for (const p of this.projects) {
      if (p.kind === "folder") {
        await this.initialize(p.id);
        result.push({
          id: p.id,
          name: p.name || p.id,
          deploy: false,
          worktrees: [
            {
              id: "folder",
              kind: "folder",
              path: p.id + "/folder",
              project: p.id,
              branch: null,
              managed: false,
              protected: false,
            },
          ],
        });
        continue;
      }
      if (p.empty) {
        result.push({
          id: p.id,
          name: p.name || p.id,
          deploy: false,
          empty: true,
          worktrees: [],
        });
        continue;
      }
      const r = await this.initialize(p.id);
      const base = p.baseBranch || "main";
      result.push({
        id: p.id,
        name: p.name || p.id,
        deploy: Boolean(p.deploy),
        worktrees: r.records.map((w) => ({
          id: w.branch === base ? "main" : w.id,
          kind: w.branch === base ? "main" : "feature",
          branch: w.branch,
          path: p.id + "/" + (w.branch === base ? "main" : "features/" + w.id),
          project: p.id,
          managed: w.branch === base ? false : w.managed,
          protected: w.branch === base || !w.managed,
        })),
      });
    }
    return result;
  }
  async selected(project, worktree = "main") {
    const p = await this.initialize(project);
    if (p.project.kind === "folder") {
      if (!["main", "folder"].includes(worktree))
        throw Error("Plain folder has no Git feature worktrees");
      return {
        ...p,
        cwd: p.main,
        branch: null,
        kind: "folder",
        managed: false,
      };
    }
    if (worktree === "main")
      return {
        ...p,
        cwd: p.main,
        branch: p.project.baseBranch || "main",
        kind: "main",
        managed: false,
      };
    const record = p.records.find(
      (w) => w.id === worktree && w.branch !== (p.project.baseBranch || "main"),
    );
    if (!record) throw Error("Feature worktree is not registered");
    return {
      ...p,
      ...record,
      cwd: await realpath(record.cwd),
      kind: "feature",
    };
  }
  async browse(project, worktree, path = "") {
    const w = await this.selected(project, worktree);
    if (!visiblePath(path))
      throw Error("Private or generated path is excluded");
    const target = await inside(w.cwd, path);
    if (!visiblePath(relative(await realpath(w.cwd), target)))
      throw Error("Private or generated path is excluded");
    const st = await lstat(target);
    if (st.isDirectory()) {
      const entries = [];
      for (const item of (await readdir(target, { withFileTypes: true })).sort(
        (a, b) => a.name.localeCompare(b.name),
      )) {
        const rel = join(path, item.name);
        if (!visiblePath(rel) || item.isSymbolicLink()) continue;
        entries.push({
          name: item.name,
          path: rel,
          directory: item.isDirectory(),
        });
        if (entries.length >= 300) break;
      }
      return { path, entries };
    }
    if (!st.isFile() || st.size > 512 * 1024)
      throw Error("File preview is limited to 512 KiB");
    const body = await readFile(target);
    if (body.includes(0)) throw Error("Binary file; use its artifact download");
    return { path, text: body.toString("utf8"), size: st.size };
  }
  async status(project, worktree) {
    const w = await this.selected(project, worktree);
    if (w.kind === "folder")
      return {
        project,
        worktree,
        kind: "folder",
        branch: null,
        head: null,
        main: null,
        changes: null,
        note: "Plain folder; edits use the original files. Git is not initialized and no Git operation is available.",
      };
    return {
      project,
      worktree,
      kind: w.kind,
      branch: w.branch,
      head: await git(w.cwd, ["rev-parse", "HEAD"]),
      changes: await git(w.cwd, [
        "status",
        "--porcelain=v1",
        "--untracked-files=normal",
      ]),
      main: await git(w.main, ["rev-parse", "HEAD"]),
    };
  }
  async plan(project, worktree, operation) {
    if (this.project(project).kind === "folder")
      throw Error(
        "Plain folders have no Git operations; initialize Git explicitly outside this connection flow first",
      );
    if (this.project(project).readOnly)
      throw Error("Repository is configured read-only");
    if (
      ![
        "sync-main",
        "merge-main",
        "push-feature",
        "merge-pr",
        "cleanup",
      ].includes(operation)
    )
      throw Error("Unknown Git operation");
    const active = this.store
      .activeTasks()
      .filter(
        (t) =>
          t.conversationId === worktree &&
          ["queued", "running", "waiting-approval"].includes(t.status),
      );
    if (
      operation !== "sync-main" &&
      active.some((t) => t.id !== this.callerTask)
    )
      throw Error("Wait for active feature tasks before a Git operation");
    if (operation === "cleanup" && active.length)
      throw Error("Feature worktree still has an active task");
    const snapshot = await this.status(project, worktree);
    if (operation !== "sync-main" && snapshot.kind !== "feature")
      throw Error("This operation requires a feature worktree");
    if (snapshot.changes)
      throw Error(
        "Commit or preserve all local/untracked changes before this operation",
      );
    const plan = {
      id: randomUUID(),
      project,
      worktree,
      operation,
      snapshot,
      expires: Date.now() + 600000,
    };
    this.store.set("git-plan:" + plan.id, plan);
    return plan;
  }
  async apply(planId) {
    const plan = this.store.get("git-plan:" + planId);
    if (!plan || plan.expires < Date.now() || plan.consumed)
      throw Error("Git plan expired or already consumed");
    const current = await this.status(plan.project, plan.worktree);
    if (JSON.stringify(current) !== JSON.stringify(plan.snapshot))
      throw Error("Git state changed; review a fresh plan");
    const w = await this.selected(plan.project, plan.worktree);
    const base = w.project.baseBranch || "main";
    if (plan.operation === "cleanup" && !w.managed)
      throw Error(
        "Imported feature worktree is protected; verify its original runtime before cleanup",
      );
    if (plan.operation !== "sync-main")
      for (const task of this.store.activeTasks())
        if (
          task.conversationId === plan.worktree &&
          ["queued", "running", "waiting-approval"].includes(task.status) &&
          (plan.operation === "cleanup" || task.id !== this.callerTask)
        )
          throw Error("Feature worktree still has an active task");
    if (!this.store.claim("git-execution:" + planId, { started: Date.now() }))
      throw Error("Git plan was already started; inspect its receipt");
    this.store.set("git-plan:" + planId, {
      ...plan,
      consumed: true,
      outcome: "started",
    });
    let output;
    try {
      switch (plan.operation) {
        case "sync-main":
          if (await git(w.main, ["status", "--porcelain=v1"]))
            throw Error("Main contains local changes");
          await git(w.main, ["fetch", "origin", base]);
          output = await git(w.main, ["merge", "--ff-only", "origin/" + base]);
          break;
        case "merge-main":
          await git(w.cwd, ["fetch", "origin", base]);
          output = await git(w.cwd, ["merge", "--no-edit", "origin/" + base]);
          break;
        case "push-feature":
          output = await git(w.cwd, [
            "push",
            "--set-upstream",
            "origin",
            w.branch,
          ]);
          break;
        case "merge-pr": {
          const { stdout } = await exec(
            "gh",
            [
              "pr",
              "view",
              w.branch,
              "--json",
              "number,headRefName,baseRefName,state,headRefOid,statusCheckRollup",
            ],
            { cwd: w.cwd, timeout: 30000 },
          );
          const pr = JSON.parse(stdout);
          if (
            pr.headRefName !== w.branch ||
            pr.headRefOid !== current.head ||
            pr.baseRefName !== base ||
            pr.state !== "OPEN"
          )
            throw Error("An open feature → main PR is required");
          await git(w.cwd, ["fetch", "origin", base]);
          try {
            await git(w.cwd, [
              "merge-base", "--is-ancestor", "refs/remotes/origin/" + base, current.head,
            ]);
          } catch {
            throw Error("Feature is behind the latest origin/" + base + "; update it and review a fresh diff before merging");
          }
          if (!Array.isArray(pr.statusCheckRollup))
            throw Error("GitHub did not provide the status of this PR's checks");
          if (pr.statusCheckRollup.length) {
            const check = await exec(
              "gh",
              ["pr", "checks", String(pr.number), "--json", "bucket,name,link"],
              { cwd: w.cwd, timeout: 30000 },
            );
            const checks = JSON.parse(check.stdout);
            if (!checks.length || checks.some((c) => !["pass", "skipping"].includes(c.bucket)))
              throw Error("All CI checks must pass before merge");
          }
          // GitHub still enforces required workflows, reviews and branch protection.
          const merged = await exec(
            "gh",
            [
              "pr",
              "merge",
              String(pr.number),
              "--merge",
              "--match-head-commit",
              current.head,
            ],
            { cwd: w.cwd, timeout: 60000 },
          );
          await git(w.main, ["fetch", "origin", base]);
          if (await git(w.main, ["status", "--porcelain=v1"]))
            throw Error("PR merged; main has local changes and was preserved");
          await git(w.main, ["merge", "--ff-only", "origin/" + base]);
          output = merged.stdout;
          break;
        }
        case "cleanup":
          await git(w.main, ["fetch", "origin", base]);
          try {
            await git(w.cwd, [
              "merge-base",
              "--is-ancestor",
              "HEAD",
              "origin/" + base,
            ]);
          } catch {
            const found = await exec(
              "gh",
              [
                "pr",
                "view",
                w.branch,
                "--json",
                "state,baseRefName,headRefOid",
              ],
              { cwd: w.cwd, timeout: 30000 },
            );
            const pr = JSON.parse(found.stdout);
            if (
              pr.state !== "MERGED" ||
              pr.baseRefName !== base ||
              pr.headRefOid !== current.head
            )
              throw Error("Feature is not verified merged into main");
          }
          if (await git(w.main, ["status", "--porcelain=v1"]))
            throw Error("Main has local changes; preserve it");
          await git(w.main, ["merge", "--ff-only", "origin/" + base]);
          await git(w.repo, ["worktree", "remove", w.cwd]);
          // Expected-old SHA keeps squash-merged cleanup safe without force-deleting
          // a branch that another client advanced after the reviewed snapshot.
          await git(w.main, [
            "update-ref",
            "-d",
            "refs/heads/" + w.branch,
            current.head,
          ]);
          output = "Removed merged feature worktree and its exact local branch";
          break;
      }
      this.store.set("git-plan:" + planId, {
        ...plan,
        consumed: true,
        outcome: "completed",
      });
      return {
        operation: plan.operation,
        output: output?.slice(-12000) || "Completed",
      };
    } catch (error) {
      this.store.set("git-plan:" + planId, {
        ...plan,
        consumed: true,
        outcome: "needs-review",
      });
      throw Error(
        "Git operation stopped; inspect its state before retrying. " +
          String(error.stderr || error.message).slice(0, 1500),
      );
    }
  }
}
