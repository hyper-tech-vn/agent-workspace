import { deploymentRequested } from "../deployment-intent.mjs";

// These task-scoped tools enforce their own file, repository and delivery bounds.
// External MCP servers and native filesystem/command permission requests still need review.
const scoped = new Set([
  "task_context",
  "ask_user",
  "attachment_read",
  "checkpoint_save",
  "git_status",
  "git_plan",
  "git_apply",
  "publish_artifact",
  "deploy_status",
  "repository_catalog",
  "repository_context",
  "repository_read",
  "repository_workspace",
]);
export function preapprovedTaskTool(name, task) {
  if (name === "deploy_start")
    return (
      deploymentRequested(task) &&
      ["workspace-write", "full-access"].includes(task.mode)
    );
  if (
    ["git_plan", "git_apply", "repository_workspace"].includes(name) &&
    !["workspace-write", "full-access"].includes(task.mode)
  )
    return false;
  return scoped.has(name);
}
