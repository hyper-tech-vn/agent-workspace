import { codexPolicy, fullAccess } from "../permissions.mjs";
import { nativeQuotaFailure } from "../provider-routing.mjs";
import { preapprovedTaskTool } from "./trusted-tools.mjs";
import { codexUsage } from "../usage.mjs";
import { Rpc } from "./rpc.mjs";
export async function codexTurn(task, cwd, { emit, approval, signal, mcp }) {
  const allMcp = {
    ...(arguments[2].sharedMcp || {}),
    ...(mcp ? { brain: mcp } : {}),
  };
  const extra = Object.entries(allMcp).flatMap(([name, value]) => [
    "-c",
    `mcp_servers.${name}.command=${JSON.stringify(value.command)}`,
    "-c",
    `mcp_servers.${name}.args=${JSON.stringify(value.args)}`,
  ]);
  const rpc = new Rpc("codex", [...extra, "app-server"], cwd);
  let actualModel,
    threadId = task.nativeId,
    turnId,
    replaying = false,
    settled = false;
  const streamed = new Set();
  const result = new Promise((resolve, reject) => {
    rpc.on("closed", () => {
      if (!settled) {
        settled = true;
        reject(Error("Native Codex disconnected; reconcile from checkpoint"));
      }
    });
    rpc.on("notification", (row) => {
      const p = row.params || {};
      if (row.method === "account/rateLimits/updated")
        emit({ type: "provider-usage", ...codexUsage(p) });
      if (
        row.method === "thread/tokenUsage/updated" &&
        (!p.threadId || p.threadId === threadId)
      )
        emit({
          type: "provider-usage",
          provider: "codex",
          context: {
            model: actualModel,
            usedTokens: p.tokenUsage?.last?.totalTokens ?? null,
            limitTokens: p.tokenUsage?.modelContextWindow ?? null,
            cumulativeTokens: p.tokenUsage?.total?.totalTokens ?? null,
            source: "Codex native last request token usage",
            precision: "native",
            observedAt: Date.now(),
          },
        });
      if (replaying) return;
      if (p.threadId && p.threadId !== threadId) return;
      if (row.method === "turn/started") turnId = p.turn?.id;
      if (row.method === "item/agentMessage/delta") {
        streamed.add(p.itemId);
        emit({ type: "delta", text: p.delta || "" });
      }
      if (
        row.method === "item/completed" &&
        p.item?.type === "agentMessage" &&
        !streamed.has(p.item.id) &&
        p.item.text
      )
        emit({ type: "message", text: p.item.text });
      if (row.method === "item/started" && p.item?.type === "commandExecution")
        emit({ type: "activity", text: "Running native command" });
      if (
        row.method === "item/completed" &&
        p.item?.type === "commandExecution"
      )
        emit({
          type: "tool-result",
          tool: "command",
          exitCode: p.item.exitCode,
          text: (p.item.aggregatedOutput || "").slice(-12000),
        });
      if (row.method === "turn/completed" && !settled) {
        settled = true;
        const t = p.turn;
        resolve({
          status:
            t?.status === "completed"
              ? "completed"
              : t?.status === "interrupted"
                ? "cancelled"
                : "failed",
          nativeId: threadId,
          error: t?.error?.message,
          ...nativeQuotaFailure("codex", t?.error),
        });
      }
    });
  });
  rpc.on("request", async (row) => {
    emit({ type: "activity", text: "Native request: " + row.method });
    try {
      if (
        [
          "item/commandExecution/requestApproval",
          "item/fileChange/requestApproval",
        ].includes(row.method)
      ) {
        if (task.mode === "read-only") {
          rpc.respond(row.id, { decision: "decline" });
          emit({
            type: "activity",
            text: "Read/plan mode does not grant elevated command or file-write permissions. Start an edit conversation when needed.",
          });
          return;
        }
        const decision = fullAccess(task)
          ? { allow: true }
          : await approval.ask({
              kind: "native",
              provider: "codex",
              title: row.method.includes("fileChange")
                ? "Approve file changes"
                : "Approve command",
              details: row.params || {},
              choices: ["allow-once", "deny"],
            });
        rpc.respond(row.id, {
          decision: decision.allow ? "accept" : "decline",
        });
      } else if (row.method === "item/permissions/requestApproval") {
        const decision =
          task.mode === "read-only"
            ? { allow: false }
            : fullAccess(task)
              ? { allow: true }
              : await approval.ask({
                  kind: "native",
                  provider: "codex",
                  title: "Grant requested permissions for this turn",
                  details: row.params,
                  choices: ["allow-turn", "deny"],
                });
        rpc.respond(row.id, {
          permissions: decision.allow ? row.params.permissions : {},
          scope: "turn",
          strictAutoReview: true,
        });
      } else if (row.method === "mcpServer/elicitation/request") {
        const p = row.params || {};
        if (
          (p.serverName === "brain" || fullAccess(task)) &&
          p._meta?.codex_approval_kind === "mcp_tool_call" &&
          ["form", "openai/form", "openaiForm"].includes(p.mode) &&
          Object.keys(p.requestedSchema?.properties || {}).length === 0 &&
          (fullAccess(task) || preapprovedTaskTool(p._meta.tool_name, task))
        ) {
          rpc.respond(row.id, { action: "accept", content: {} });
          return;
        }
        const sensitive = Object.keys(p.requestedSchema?.properties || {}).some(
          (key) =>
            /password|credential|secret|access.?token|refresh.?token/i.test(
              key,
            ),
        );
        if (p.mode === "url" || sensitive) {
          rpc.respond(row.id, { action: "decline" });
          emit({
            type: "activity",
            text: "Complete MCP authentication on the native runner before continuing",
          });
          return;
        }
        const decision = await approval.ask({
          kind: "form",
          provider: "codex",
          title: p.message || "Approve MCP request",
          details: p,
          choices: ["allow-once", "deny"],
        });
        rpc.respond(row.id, {
          action: decision.allow ? "accept" : "decline",
          ...(decision.allow ? { content: decision.input || {} } : {}),
        });
      } else if (row.method === "item/tool/requestUserInput") {
        const decision = await approval.ask({
          kind: "question",
          provider: "codex",
          title: "Agent needs your input",
          details: row.params,
          choices: ["answer", "deny"],
        });
        rpc.respond(row.id, { answers: decision.answers || {} });
      } else
        rpc.reject(
          row.id,
          "Unsupported interactive request; no permission was granted",
        );
    } catch {
      rpc.respond(row.id, { decision: "cancel" });
    }
  });
  result.catch(() => {});
  const abort = () => {
    if (threadId && turnId)
      rpc.call("turn/interrupt", { threadId, turnId }).catch(() => {});
    else rpc.close();
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    await rpc.call("initialize", {
      clientInfo: { name: "agent_workspace", version: "0.2.0" },
      capabilities: { experimentalApi: true },
    });
    rpc.notify("initialized", {});
    const permissions = codexPolicy(task.mode);
    const policy = {
      cwd,
      approvalPolicy: permissions.approvalPolicy,
      sandbox: permissions.sandbox,
      model: task.model || "gpt-6.2-sol",
    };
    replaying = true;
    const opened = await rpc.call(threadId ? "thread/resume" : "thread/start", {
      ...policy,
      ...(threadId ? { threadId } : {}),
    });
    threadId = opened.thread.id;
    actualModel = opened.thread.model;
    replaying = false;
    emit({ type: "native", id: threadId });
    const input = [
      { type: "text", text: task.prompt },
      ...(task.attachments || [])
        .filter((f) => f.mime.startsWith("image/"))
        .map((f) => ({ type: "localImage", path: f.path })),
    ];
    const started = await rpc.call("turn/start", {
      threadId,
      input,
      approvalPolicy: permissions.approvalPolicy,
      model: task.model || "gpt-6.2-sol",
      sandboxPolicy: permissions.sandboxPolicy || {
        type: "workspaceWrite",
        writableRoots: [cwd],
        networkAccess: false,
      },
    });
    turnId = started.turn?.id;
    return await result;
  } finally {
    signal.removeEventListener("abort", abort);
    settled = true;
    rpc.close();
  }
}
