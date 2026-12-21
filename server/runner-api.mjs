import { workspaceDiff } from "./workspace-diff.mjs";
import { execFile } from "node:child_process";
import { readUsage } from "./usage.mjs";
import { Projects } from "./projects.mjs";
import { repositoryCatalog, repositoryContext } from "./repository-context.mjs";
import {
  connectionStatus,
  discoverRepositories,
  beginConnection,
  connectionJob,
} from "./connections.mjs";
export async function driver(command, input) {
  if (!Array.isArray(command) || !command.length)
    throw Error("Browser driver is not configured");
  return new Promise((resolve, reject) => {
    const child = execFile(
      command[0],
      command.slice(1),
      { timeout: 55000, maxBuffer: 12 * 1024 * 1024 },
      (error, stdout) => {
        if (error)
          return reject(
            Error(
              "Browser action was not acknowledged; inspect it before retrying",
            ),
          );
        try {
          const data = JSON.parse(stdout);
          if (data.error) throw Error(data.error);
          resolve(data);
        } catch (e) {
          reject(e);
        }
      },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(input));
  });
}
export async function runnerAction(config, store, action, args, options = {}) {
  const projects = new Projects(config, store);
  switch (action) {
    case "repository-catalog":
      return repositoryCatalog(config, store);
    case "repository-context":
      return repositoryContext(config, store, args.project);
    case "connections":
      return {
        ...(await connectionStatus(config)),
        jobs: (store.get("connection-recent") || []).map((id) =>
          connectionJob(store, id),
        ),
      };
    case "github-repositories":
      return discoverRepositories(args.owner);
    case "connect-repository":
      return beginConnection(config, store, args, options.onConnectionsChanged);
    case "connection-status":
      return connectionJob(store, args.id);
    case "usage": {
      const selected = args.taskId ? store.task(args.taskId) : null;
      const native = selected
        ? store
            .history(selected.id)
            .reverse()
            .find((t) => t.provider === args.provider && t.nativeId)
        : null;
      const snapshot = await readUsage(args.provider, config.legacyCwd, {
        threadId: args.provider === "codex" ? native?.nativeId : undefined,
        force: args.force === true,
      });
      const context = native
        ? store
            .taskEvents(native.id)
            .map((r) => r.event)
            .filter(
              (e) =>
                e.type === "provider-usage" &&
                e.provider === args.provider &&
                e.context,
            )
            .at(-1)?.context
        : null;
      return { ...snapshot, context: context || null };
    }
    case "workspaces":
      return { projects: await projects.list() };
    case "browse":
      return projects.browse(args.project, args.worktree, args.path);
    case "git-diff":
      return workspaceDiff(projects, args.project, args.worktree, args);
    case "git-status":
      return projects.status(args.project, args.worktree);
    case "git-plan":
      return projects.plan(args.project, args.worktree, args.operation);
    case "git-apply":
      return projects.apply(args.planId);
    case "browser":
      if (
        ![
          "status",
          "take",
          "release",
          "screenshot",
          "navigate",
          "click",
          "type",
          "key",
          "scroll",
        ].includes(args.action)
      )
        throw Error("Unsupported browser action");
      return driver(config.browserCommand, args);
    default:
      throw Error("Unsupported runner action");
  }
}
