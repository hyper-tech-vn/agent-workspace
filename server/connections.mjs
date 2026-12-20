import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  lstat,
  writeFile,
} from "node:fs/promises";
import { resolve, join, relative, isAbsolute, basename } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { git, visiblePath } from "./projects.mjs";
const exec = promisify(execFile);
const ownerPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/;
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
let busy = false;
const contains = (root, path) => {
  const p = relative(root, path);
  return p === "" || (p !== ".." && !p.startsWith("../") && !isAbsolute(p));
};
async function gh(endpoint) {
  try {
    const { stdout } = await exec("gh", ["api", endpoint], {
      timeout: 30000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...process.env,
        GH_PROMPT_DISABLED: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    return JSON.parse(stdout);
  } catch {
    throw Error(
      "GitHub request failed. Check native gh authentication and repository access on this runner; no credentials are imported into the web.",
    );
  }
}
async function roots(config) {
  return Promise.all(
    (config.connectionRoots || [config.legacyCwd]).map((p) => realpath(p)),
  );
}
async function permitted(config, path, managed = false) {
  const target = await realpath(path);
  const allowed = managed
    ? [await realpath(config.connectionDirectory)]
    : await roots(config);
  if (!allowed.some((root) => contains(root, target)))
    throw Error(
      "Folder is outside this runner's configured connectionRoots. Add its parent to the local runner configuration first.",
    );
  if (!visiblePath(target))
    throw Error("Private or generated folders cannot be connected");
  return target;
}
export async function loadConnections(config) {
  if (!config.connectionsFile) return [];
  let meta;
  try {
    meta = await lstat(config.connectionsFile);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  if (
    !meta.isFile() ||
    meta.isSymbolicLink() ||
    meta.size > 2 * 1024 * 1024 ||
    meta.mode & 0o077
  )
    throw Error("Private connections registry required");
  const saved = JSON.parse(await readFile(config.connectionsFile, "utf8"));
  if (
    saved.version !== 1 ||
    !Array.isArray(saved.projects) ||
    saved.projects.length > 200
  )
    throw Error("Invalid connections registry");
  const items = [];
  for (const p of saved.projects) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(p.id) || !isAbsolute(p.path))
      throw Error("Invalid connected repository");
    const path = await permitted(config, p.path, p.managed === true);
    items.push({
      id: p.id,
      name: String(p.name || p.id).slice(0, 100),
      path,
      baseBranch: p.baseBranch || "main",
      repository: p.repository,
      empty: p.empty === true,
      readOnly: p.readOnly === true,
      managed: p.managed === true,
      kind: p.kind === "folder" ? "folder" : "repository",
    });
  }
  return items;
}
export function mergeConnections(projects = [], connected = []) {
  const all = [...projects];
  for (const item of connected) {
    const prior = all.find((p) => p.id === item.id || p.path === item.path);
    if (prior) {
      if (prior.path !== item.path)
        throw Error("Connected repository conflicts with a trusted project");
      continue;
    }
    all.push(item);
  }
  if (all.length > 200) throw Error("Repository limit reached");
  return all;
}
async function save(config, items) {
  if (!config.connectionsFile)
    throw Error("Connection persistence is not configured");
  const path = config.connectionsFile + "." + randomUUID() + ".next";
  await writeFile(path, JSON.stringify({ version: 1, projects: items }), {
    mode: 0o600,
    flag: "wx",
  });
  await rename(path, config.connectionsFile);
}
async function serialized(fn) {
  if (busy)
    throw Error(
      "Another repository connection is in progress; inspect its result before retrying",
    );
  busy = true;
  try {
    return await fn();
  } finally {
    busy = false;
  }
}
async function inspect(path, metadata = {}, allowFolder = false) {
  let top;
  try {
    top = await realpath(await git(path, ["rev-parse", "--show-toplevel"]));
  } catch {
    if (
      (await git(path, ["rev-parse", "--is-bare-repository"]).catch(
        () => "",
      )) === "true"
    )
      throw Error(
        "Bare Git repositories have no working files; choose an existing worktree instead",
      );
    if (allowFolder && !(await lstat(join(path, ".git")).catch(() => null)))
      return { ...metadata, path, kind: "folder", empty: false };
    throw Error("Folder is not a Git repository");
  }
  if (top !== path) throw Error("Choose the repository root folder");
  let branch = metadata.baseBranch;
  if (!branch)
    branch = await git(path, [
      "symbolic-ref",
      "--short",
      "refs/remotes/origin/HEAD",
    ])
      .then((x) => x.replace(/^origin\//, ""))
      .catch(async () => {
        if (
          await git(path, ["rev-parse", "--verify", "refs/heads/main"]).catch(
            () => "",
          )
        )
          return "main";
        return git(path, ["symbolic-ref", "--short", "HEAD"]);
      });
  await git(path, ["check-ref-format", "--branch", branch]);
  const empty = !(await git(path, ["rev-parse", "--verify", "HEAD"]).catch(
    () => "",
  ));
  return { ...metadata, path, baseBranch: branch, empty };
}
function identity(path, existing) {
  const prior = existing.find((p) => p.path === path);
  if (prior) return prior.id;
  const name =
    basename(path)
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .slice(0, 50) || "repository";
  return existing.some((p) => p.id === name)
    ? name + "-" + createHash("sha256").update(path).digest("hex").slice(0, 8)
    : name;
}
async function existingRepository(known, path, kind, cache) {
  const direct = known.find((p) => p.path === path);
  if (direct || kind === "folder") return direct;
  async function common(cwd) {
    if (!cache.has(cwd))
      cache.set(
        cwd,
        await git(cwd, ["rev-parse", "--git-common-dir"])
          .then((dir) => realpath(resolve(cwd, dir)))
          .catch(() => null),
      );
    return cache.get(cwd);
  }
  const selected = await common(path);
  if (!selected) return null;
  for (const p of known)
    if (p.kind !== "folder" && (await common(p.path)) === selected) return p;
  return null;
}
export async function connectionStatus(config) {
  let account = null,
    organizations = [],
    organizationsComplete = false;
  try {
    const user = await gh("user");
    if (typeof user.login !== "string")
      throw Error("Native account unavailable");
    account = { login: user.login, url: user.html_url };
    for (let page = 1; page <= 10; page++) {
      const rows = await gh("user/orgs?per_page=100&page=" + page);
      organizations.push(...rows.map((x) => ({ login: x.login })));
      if (rows.length < 100) {
        organizationsComplete = true;
        break;
      }
    }
  } catch {}
  return {
    account,
    organizations,
    status: account ? "verified" : "unavailable",
    organizationsStatus: organizationsComplete
      ? "complete"
      : account
        ? "partial"
        : "unavailable",
    roots: await roots(config),
    nativeLoginCommand: "gh auth login --web --hostname github.com",
    note: "Authentication stays in native GitHub CLI. Choose folders on this runner, not on the phone/browser device.",
  };
}
export async function discoverRepositories(owner) {
  if (!ownerPattern.test(owner)) throw Error("Invalid GitHub owner");
  const result = [];
  const account = await gh("user");
  for (let page = 1; page <= 10; page++) {
    // user/repos includes the account's private repositories; organization listing
    // is separate so access is evaluated by GitHub, never inferred from a URL.
    const endpoint =
      account.login.toLowerCase() === owner.toLowerCase()
        ? "user/repos?affiliation=owner&"
        : "orgs/" + owner + "/repos?";
    const rows = await gh(endpoint + "per_page=100&page=" + page);
    result.push(
      ...rows
        .filter((x) => !x.archived && !x.disabled)
        .map((x) => ({
          owner,
          name: x.name,
          fullName: x.full_name,
          description: String(x.description || "").slice(0, 300),
          baseBranch: x.default_branch || "main",
          maybeEmpty: x.size === 0,
          writable: x.permissions?.push === true,
          repository: x.html_url,
        })),
    );
    if (rows.length < 100) return { repositories: result, truncated: false };
  }
  return { repositories: result, truncated: true };
}
export async function connectFolder(config, path) {
  return serialized(async () => {
    const target = await permitted(config, path);
    const existing = await loadConnections(config),
      known = mergeConnections(config.projects, existing);
    const folders = [];
    try {
      await git(target, ["rev-parse", "--show-toplevel"]);
      folders.push(target);
    } catch {
      for (const item of (await readdir(target, { withFileTypes: true })).sort(
        (a, b) => a.name.localeCompare(b.name),
      )) {
        if (
          !item.isDirectory() ||
          !visiblePath(item.name) ||
          folders.length >= 200
        )
          continue;
        const candidate = join(target, item.name);
        if (await lstat(join(candidate, ".git")).catch(() => null))
          folders.push(candidate);
      }
    }
    if (!folders.length) folders.push(target);
    const added = [];
    const commonDirectories = new Map();
    for (const folder of folders) {
      const selected = await permitted(config, folder);
      const p = await inspect(selected, {}, true);
      const previous = await existingRepository(
        known,
        selected,
        p.kind,
        commonDirectories,
      );
      if (previous) {
        if (previous.kind === "folder" && p.kind !== "folder") {
          const index = existing.findIndex((row) => row.id === previous.id);
          if (index < 0)
            throw Error(
              "Git is now initialized; update this trusted local folder profile to a repository first",
            );
          existing[index] = {
            ...p,
            id: previous.id,
            name: previous.name,
            managed: previous.managed,
            readOnly: previous.readOnly === true,
          };
          added.push({ id: previous.id, status: "connected-as-repository" });
          continue;
        }
        if (!added.some((p) => p.id === previous.id))
          added.push({ id: previous.id, status: "existing-preserved" });
        continue;
      }
      const id = identity(selected, known),
        row = { ...p, id, name: basename(selected), managed: false };
      existing.push(row);
      known.push(row);
      added.push({ id, status: "connected" });
    }
    mergeConnections([], known);
    await save(config, existing);
    return {
      projects: added,
      note: "Existing branches, working changes and remotes were preserved.",
    };
  });
}
export async function connectGitHub(config, owner, names, progress = () => {}) {
  return serialized(async () => {
    if (
      !Array.isArray(names) ||
      !names.length ||
      names.length > 200 ||
      names.some((n) => !namePattern.test(n))
    )
      throw Error("Choose 1–200 repository names");
    const available = (await discoverRepositories(owner)).repositories;
    const selected = [...new Set(names)].map((name) => {
      const p = available.find((p) => p.name === name);
      if (!p)
        throw Error("Repository is unavailable to the current GitHub account");
      return p;
    });
    const existing = await loadConnections(config),
      known = mergeConnections(config.projects, existing),
      results = [];
    await mkdir(config.connectionDirectory, { recursive: true, mode: 0o700 });
    for (const item of selected) {
      const prior = known.find((p) => p.repository === item.repository);
      if (prior) {
        results.push({ id: prior.id, status: "existing-preserved" });
        progress(results);
        continue;
      }
      const parent = join(config.connectionDirectory, owner);
      await mkdir(parent, { recursive: true, mode: 0o700 });
      await permitted(config, parent, true);
      const path = join(parent, item.name);
      if (await lstat(path).catch(() => null))
        throw Error(
          "Destination already exists; use Connect folder to inspect and preserve it",
        );
      const url = new URL(item.repository);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname.toLowerCase() !==
          ("/" + owner + "/" + item.name).toLowerCase()
      )
        throw Error("Native GitHub returned an unexpected repository URL");
      const args = [
        "repo",
        "clone",
        url.href,
        path,
        "--",
        "--filter=blob:none",
        "--single-branch",
      ];
      if (!item.maybeEmpty) args.push("--branch", item.baseBranch);
      try {
        await exec("gh", args, {
          timeout: 600000,
          maxBuffer: 64000,
          env: {
            ...process.env,
            GH_PROMPT_DISABLED: "1",
            GIT_TERMINAL_PROMPT: "0",
          },
        });
      } catch {
        throw Error(
          "Clone was not acknowledged. Existing/partial files were preserved; inspect the destination before retrying.",
        );
      }
      const checked = await permitted(config, path, true),
        p = await inspect(checked, {
          baseBranch: item.baseBranch,
          repository: item.repository,
          empty: item.empty,
          readOnly: !item.writable,
        });
      const row = {
        ...p,
        id: identity(checked, known),
        name: item.name,
        managed: true,
      };
      known.push(row);
      existing.push(row);
      mergeConnections([], known);
      await save(config, existing);
      results.push({
        id: row.id,
        status: "connected",
        empty: row.empty,
        readOnly: row.readOnly,
      });
      progress(results);
    }
    return {
      projects: results,
      note: "No repository code, package install or deployment was executed.",
    };
  });
}

const runningConnections = new Set();
export function beginConnection(config, store, args, onComplete = () => {}) {
  if (
    !/^[0-9a-f-]{36}$/.test(args.requestId || "") ||
    !["folder", "github"].includes(args.kind)
  )
    throw Error("Connection identity and kind required");
  const key = "connection:" + args.requestId;
  const payload = JSON.stringify({
    kind: args.kind,
    path: args.path,
    owner: args.owner,
    names: args.names,
  });
  const fingerprint = createHash("sha256").update(payload).digest("hex");
  const existing = store.get(key);
  if (existing) {
    if (existing.fingerprint !== fingerprint)
      throw Error("Connection identity belongs to a different request");
    return connectionJob(store, args.requestId);
  }
  const initial = {
    id: args.requestId,
    kind: args.kind,
    status: "running",
    fingerprint,
    started: Date.now(),
    projects: [],
  };
  if (!store.claim(key, initial))
    throw Error("Connection already started; inspect its status");
  store.set(
    "connection-recent",
    [args.requestId, ...(store.get("connection-recent") || [])].slice(0, 20),
  );
  runningConnections.add(args.requestId);
  const progress = (projects) =>
    store.set(key, {
      ...initial,
      projects: [...projects],
      updated: Date.now(),
    });
  void (
    args.kind === "folder"
      ? connectFolder(config, args.path)
      : connectGitHub(config, args.owner, args.names, progress)
  )
    .then((result) => {
      store.set(key, {
        ...initial,
        ...result,
        status: "completed",
        finished: Date.now(),
      });
      void Promise.resolve()
        .then(onComplete)
        .catch(() => {});
    })
    .catch((error) =>
      store.set(key, {
        ...store.get(key),
        status: "needs-review",
        error: error.message,
        finished: Date.now(),
      }),
    )
    .finally(() => runningConnections.delete(args.requestId));
  return initial;
}
export function connectionJob(store, id) {
  const job = store.get("connection:" + id);
  if (!job) throw Error("Unknown repository connection");
  if (job.status === "running" && !runningConnections.has(id)) {
    const result = {
      ...job,
      status: "uncertain",
      error:
        "Runner restarted before acknowledging this connection. Inspect existing files and import completed repositories; no clone was replayed.",
    };
    store.set("connection:" + id, result);
    return result;
  }
  return job;
}
