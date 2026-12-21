import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, realpath } from "node:fs/promises";
import { resolve, relative, isAbsolute, dirname } from "node:path";
import { inside, visiblePath, git } from "./projects.mjs";
const exec = promisify(execFile);
const LIMIT = 256 * 1024;
async function readGit(cwd, args) {
  try {
    const { stdout } = await exec(
      "git",
      [
        "--no-optional-locks",
        "--literal-pathspecs",
        "-c",
        "core.fsmonitor=false",
        "-C",
        cwd,
        ...args,
      ],
      {
        timeout: 15000,
        maxBuffer: LIMIT,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" },
      },
    );
    return { text: stdout, truncated: false };
  } catch (error) {
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      return {
        text: String(error.stdout || "").slice(0, LIMIT),
        truncated: true,
      };
    throw Error("Unable to read the selected Git diff");
  }
}
async function safePath(cwd, path) {
  if (
    typeof path !== "string" ||
    !path ||
    path.length > 1024 ||
    isAbsolute(path) ||
    /[\x00-\x1f\x7f\\]/.test(path) ||
    path.split("/").some((p) => p === ".." || p === ".") ||
    !visiblePath(path)
  )
    return false;
  try {
    if ((await lstat(resolve(cwd, path))).isSymbolicLink()) return false;
    const target = await inside(cwd, path);
    return visiblePath(relative(await realpath(cwd), target));
  } catch (error) {
    if (error.code !== "ENOENT") return false;
    // Deleted tracked files are still readable, but their nearest existing parent
    // must remain in the selected worktree (including resolved symlink parents).
    let parent = dirname(path);
    while (true) {
      try {
        const target = await inside(cwd, parent);
        return visiblePath(relative(await realpath(cwd), target));
      } catch (e) {
        if (e.code !== "ENOENT" || parent === ".") return false;
        parent = dirname(parent);
      }
    }
  }
}
export async function workspaceDiff(
  projects,
  project,
  worktree,
  { scope = "unstaged", path } = {},
) {
  if (!["all", "unstaged", "staged", "branch"].includes(scope))
    throw Error("Unsupported diff scope");
  const w = await projects.selected(project, worktree);
  if (w.kind === "folder")
    return {
      scope,
      files: [],
      text: "",
      note: "This folder is not a Git repository.",
    };
  const head = await git(w.cwd, ["rev-parse", "HEAD"]);
  let base = null;
  if (scope === "branch" || scope === "all")
    base = await git(w.cwd, [
      "merge-base",
      head,
      await git(w.main, ["rev-parse", "HEAD"]),
    ]);
  const comparison =
    scope === "staged"
      ? ["--cached"]
      : scope === "branch"
        ? [base, head]
        : scope === "all"
          ? [base]
          : [];
  const options = [
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--ignore-submodules=all",
  ];
  const listing = await readGit(w.cwd, [
    "diff",
    ...options,
    "--name-status",
    "-z",
    ...comparison,
    "--",
  ]);
  const fields = listing.text.split("\0");
  const candidates = [];
  for (let i = 0; i + 1 < fields.length - 1; i += 2)
    candidates.push({ status: fields[i], path: fields[i + 1] });
  if (scope === "unstaged" || scope === "all") {
    const untracked = await readGit(w.cwd, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    candidates.push(
      ...untracked.text
        .split("\0")
        .slice(0, -1)
        .map((path) => ({ status: "?", path })),
    );
    listing.truncated ||= untracked.truncated;
  }
  const files = [];
  for (const entry of candidates) {
    if (files.length >= 300) {
      listing.truncated = true;
      break;
    }
    if (await safePath(w.cwd, entry.path)) files.push(entry);
  }
  const result = { scope, head, base, files, truncated: listing.truncated };
  if (path === undefined) return result;
  if (
    !(await safePath(w.cwd, path)) ||
    !files.some((file) => file.path === path)
  )
    throw Error("File is not visible in this diff");
  const file = files.find((file) => file.path === path);
  if (file.status === "?") {
    const preview = await projects.browse(project, worktree, path);
    if (preview.text === undefined)
      throw Error("Select a text file to preview changes");
    const lines = preview.text ? preview.text.split("\n") : [];
    if (preview.text.endsWith("\n")) lines.pop();
    const text = lines.length
      ? "--- /dev/null\n+++ b/" +
        path +
        "\n@@ -0,0 +1," +
        lines.length +
        " @@\n" +
        lines.map((line) => "+" + line).join("\n") +
        "\n" +
        (preview.text.endsWith("\n") ? "" : "\\ No newline at end of file\n")
      : "New empty file.";
    return {
      ...result,
      path,
      text: text.slice(0, LIMIT),
      truncated: result.truncated || text.length > LIMIT,
    };
  }
  const patch = await readGit(w.cwd, [
    "diff",
    ...options,
    "--unified=3",
    ...comparison,
    "--",
    path,
  ]);
  return {
    ...result,
    path,
    text: patch.text,
    truncated: result.truncated || patch.truncated,
  };
}
