import { randomUUID } from "node:crypto";
export const providerIds = ["codex", "claude", "antigravity"];
export function routingPolicy(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid provider settings");
  const order = value.order ?? providerIds;
  if (
    typeof value !== "object" ||
    value === null ||
    !Array.isArray(order) ||
    order.length !== 3 ||
    new Set(order).size !== 3 ||
    order.some((id) => !providerIds.includes(id)) ||
    (value.enabled !== undefined && typeof value.enabled !== "boolean")
  )
    throw Error("Choose each supported provider exactly once");
  const models = {};
  for (const id of providerIds) {
    const model = value.models?.[id] ?? (id === "codex" ? "gpt-6.2-sol" : "");
    if (
      typeof model !== "string" ||
      model.length > 100 ||
      /[\r\n\0]/.test(model)
    )
      throw Error("Invalid provider model");
    models[id] = model.trim();
  }
  return { enabled: value.enabled === true, order: [...order], models };
}
export const policyKey = (owner, runner) =>
  "provider-routing:" + JSON.stringify([owner, runner]);
export function savedPolicy(store, owner, runner) {
  return routingPolicy(store.get(policyKey(owner, runner)) || {});
}
// Called only after a native terminal failure, never from displayed model text.
export function nativeQuotaFailure(provider, error) {
  const code = error?.codexErrorInfo || error?.code || error?.error?.type;
  if (
    (provider === "codex" && code === "usageLimitExceeded") ||
    (provider === "claude" &&
      ["rate_limit_error", "usage_limit_reached"].includes(code)) ||
    (provider === "antigravity" &&
      ["QUOTA_EXHAUSTED", "quota_exhausted"].includes(code))
  )
    return { reason: "quota-exhausted", quotaConfirmed: true };
  return {};
}
export function continueAfterQuota(store, task, runner) {
  if (
    !task ||
    task.status !== "failed" ||
    task.contextImport ||
    !task.routing?.enabled ||
    !runner ||
    runner.owner !== task.owner ||
    store.head(task.conversationId || task.id) !== task.id
  )
    return null;
  // Turning auto-switch off takes effect even for already running tasks.
  if (!savedPolicy(store, task.owner, task.runner).enabled) return null;
  const terminal = store
    .taskEvents(task.id)
    .map((r) => r.event)
    .filter((e) => e.type === "status")
    .at(-1);
  if (
    terminal?.status !== "failed" ||
    terminal.reason !== "quota-exhausted" ||
    terminal.quotaConfirmed !== true
  )
    return null;
  if (
    store.get("cancel:" + task.id)?.requested ||
    store
      .entries("approval")
      .some((r) => r.value.taskId === task.id && r.value.status === "pending")
  )
    return null;
  const tried = new Set([...(task.routingTried || []), task.provider]);
  const policy = routingPolicy(task.routing);
  const next = policy.order.find(
    (id) =>
      !tried.has(id) &&
      runner.providers.some((p) => p.id === id) &&
      runner.inventory?.providers?.[id]?.account?.status === "signed-in",
  );
  if (!next) {
    if (store.claim("routing-stopped:" + task.id, true))
      store.event(task.id, {
        type: "activity",
        text: "Auto-switch stopped: no untried, signed-in provider is available. Check provider settings and native login.",
      });
    return null;
  }
  const child = {
    id: randomUUID(),
    displayTitle: task.displayTitle || task.prompt,
    owner: task.owner,
    runner: task.runner,
    project: task.project,
    mode: task.mode,
    deploy: task.deploy === true,
    autoDeploy: task.autoDeploy ?? task.deploy === true,
    files: task.files || [],
    previous: task.id,
    provider: next,
    model: policy.models[next],
    routing: policy,
    routingTried: [...tried],
    prompt:
      "Continue the original task from its durable checkpoint after the previous provider exhausted quota. First inspect task_context, current files and tool/deployment receipts. Preserve the original goal, permissions and deployment setting. Do not replay completed operations; reconcile uncertain external actions before proceeding.",
  };
  try {
    if (!store.add(child)) return null;
  } catch {
    return null;
  }
  store.event(child.id, {
    type: "activity",
    text: `Auto-switch: ${task.provider} → ${next} · confirmed quota exhaustion · same workspace and checkpoint`,
  });
  return store.task(child.id);
}
