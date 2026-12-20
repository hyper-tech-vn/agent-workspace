import { execFile } from "node:child_process";
import { Projects } from "./projects.mjs";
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
export async function runnerAction(config, store, action, args) {
  const projects = new Projects(config, store);
  switch (action) {
    case "workspaces":
      return { projects: await projects.list() };
    case "browse":
      return projects.browse(args.project, args.worktree, args.path);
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
