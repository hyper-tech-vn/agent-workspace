// These task-scoped tools enforce their own file, repository and delivery bounds.
// External MCP servers and native filesystem/command permission requests still need review.
const scoped = new Set([
  "task_context",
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
    return task.deploy === true && task.mode === "workspace-write";
  if (
    ["git_plan", "git_apply", "repository_workspace"].includes(name) &&
    task.mode !== "workspace-write"
  )
    return false;
  return scoped.has(name);
}
