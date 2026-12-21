import { selectAcpModel } from "./acp-model.mjs";
import { nativeQuotaFailure } from "../provider-routing.mjs";
import { preapprovedTaskTool } from "./trusted-tools.mjs";
import { Rpc } from "./rpc.mjs";
import { readFile } from "node:fs/promises";
export async function antigravityTurn(
  task,
  cwd,
  { emit, approval, signal, mcp },
) {
  const rpc = new Rpc(
    "agy",
    [
      "acp",
      ...(task.mode === "full-access"
        ? ["--dangerously-skip-permissions"]
        : ["--sandbox"]),
      "--process-per-session",
    ],
    cwd,
    { jsonrpc: true },
  );
  let actualModel,
    sessionId = task.nativeId,
    replaying = true;
  rpc.on("notification", (row) => {
    if (row.method !== "session/update") return;
    const u = row.params?.update;
    if (u?.sessionUpdate === "usage_update")
      emit({
        type: "provider-usage",
        provider: "antigravity",
        context: {
          model: actualModel,
          usedTokens: typeof u.used === "number" ? u.used : null,
          limitTokens: typeof u.size === "number" ? u.size : null,
          source: "Antigravity native ACP usage_update",
          precision: "native",
          observedAt: Date.now(),
        },
      });
    if (replaying) return;
    if (
      u?.sessionUpdate === "agent_message_chunk" &&
      u.content?.type === "text"
    )
      emit({ type: "delta", text: u.content.text });
    if (u?.sessionUpdate === "tool_call")
      emit({ type: "activity", text: u.title || "Native tool" });
  });
  rpc.on("request", async (row) => {
    if (row.method !== "session/request_permission")
      return rpc.reject(
        row.id,
        "Client does not expose host filesystem or terminals",
      );
    try {
      const p = row.params,
        option = p.options.find((o) => o.kind === "allow_once"),
        deny = p.options.find(
          (o) => o.kind === "reject_once" || o.kind === "reject_always",
        );
      const scope = p.toolCall?.rawInput;
      if (option && task.mode === "full-access") {
        rpc.respond(row.id, {
          outcome: { outcome: "selected", optionId: option.optionId },
        });
        return;
      }
      if (
        option &&
        p.toolCall?.name === "call_mcp_tool" &&
        scope?.ServerName === "brain" &&
        preapprovedTaskTool(scope.ToolName, task)
      ) {
        rpc.respond(row.id, {
          outcome: { outcome: "selected", optionId: option.optionId },
        });
        return;
      }
      const decision = await approval.ask({
        kind: "native",
        provider: "antigravity",
        title: p.toolCall?.title || "Approve native tool",
        details: p.toolCall,
        choices: option ? ["allow-once", "deny"] : ["deny"],
      });
      const selected = decision.allow ? option : deny;
      rpc.respond(
        row.id,
        selected
          ? { outcome: { outcome: "selected", optionId: selected.optionId } }
          : { outcome: { outcome: "cancelled" } },
      );
    } catch {
      rpc.respond(row.id, { outcome: { outcome: "cancelled" } });
    }
  });
  const abort = () => rpc.notify("session/cancel", { sessionId });
  signal.addEventListener("abort", abort, { once: true });
  try {
    const init = await rpc.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "agent-workspace", version: "0.2.0" },
    });
    const params = {
      cwd,
      mcpServers: Object.entries({
        ...arguments[2].sharedMcp,
        ...(mcp ? { brain: mcp } : {}),
      }).map(([name, value]) => ({
        name,
        command: value.command,
        args: value.args,
        env: [],
      })),
    };
    let opened;
    if (sessionId) {
      if (!init.agentCapabilities?.loadSession)
        throw Error(
          "Native agent cannot load this session; explicit fresh context is required",
        );
      opened = await rpc.call("session/load", { ...params, sessionId }, 60000);
      actualModel = opened.models?.currentModelId;
    } else {
      opened = await rpc.call("session/new", params, 60000);
      sessionId = opened.sessionId;
      actualModel = opened.models?.currentModelId;
    }
    emit({ type: "native", id: sessionId });
    replaying = false;
    // "auto" is a separate, rollout-gated OS sandbox feature, not full access.
    // Full access is supplied by the CLI permission flag and scoped callbacks.
    // Keep editing in the portable accept-edits mode, without enabling auto.
    // Restricted tasks retain their native plan/sandbox and approval behavior.
    const mode = task.mode === "read-only" ? "plan" : "accept-edits";
    const available = opened.modes?.availableModes;
    if (Array.isArray(available) && !available.some((item) => item.id === mode))
      throw Error(
        `Native Antigravity does not advertise required mode: ${mode}`,
      );
    await rpc.call("session/set_mode", { sessionId, modeId: mode });
    actualModel = await selectAcpModel(rpc, sessionId, opened, task.model);
    const prompt = [{ type: "text", text: task.prompt }];
    for (const f of task.attachments || [])
      if (f.mime.startsWith("image/")) {
        if (!init.agentCapabilities?.promptCapabilities?.image)
          throw Error(
            "This native Antigravity runtime does not advertise image input",
          );
        prompt.push({
          type: "image",
          mimeType: f.mime,
          data: (await readFile(f.path)).toString("base64"),
        });
      }
    const result = await rpc.call("session/prompt", { sessionId, prompt }, 0);
    return {
      status:
        signal.aborted || result.stopReason === "cancelled"
          ? "cancelled"
          : "completed",
      nativeId: sessionId,
    };
  } catch (error) {
    const quota = nativeQuotaFailure("antigravity", error.data || error);
    if (quota.quotaConfirmed && !signal.aborted)
      return { status: "failed", nativeId: sessionId, ...quota };
    throw error;
  } finally {
    replaying = true;
    signal.removeEventListener("abort", abort);
    rpc.close();
  }
}
