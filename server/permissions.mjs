export const permissionModes = ["read-only", "workspace-write", "full-access"];
export const defaultPermissionMode = "workspace-write";
export const editableMode = (mode) =>
  mode === "workspace-write" || mode === "full-access";
export const fullAccess = (task) => task.mode === "full-access";
export const codexPolicy = (mode) => ({
  approvalPolicy: mode === "full-access" ? "never" : "on-request",
  sandbox: mode === "full-access" ? "danger-full-access" : mode,
  sandboxPolicy:
    mode === "full-access"
      ? { type: "dangerFullAccess" }
      : mode === "read-only"
        ? { type: "readOnly", networkAccess: false }
        : null,
});
