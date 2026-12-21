import { nativeQuotaFailure } from "../provider-routing.mjs";
import { preapprovedTaskTool } from "./trusted-tools.mjs";
import {
  claudeContext,
  claudeRateLimit,
  claudeStructuredUsage,
} from "../usage.mjs";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { execFileSync } from "node:child_process";
import { nativeEnvironment } from "./rpc.mjs";
export async function claudeTurn(task, cwd, { emit, approval, signal, mcp }) {
  const abortController = new AbortController(),
    abort = () => abortController.abort();
  signal.addEventListener("abort", abort, { once: true });
  const executable = execFileSync("/usr/bin/which", ["claude"], {
    encoding: "utf8",
  }).trim();
  const options = {
    cwd,
    pathToClaudeCodeExecutable: executable,
    env: nativeEnvironment(),
    abortController,
    permissionMode:
      task.mode === "full-access"
        ? "bypassPermissions"
        : task.mode === "read-only"
          ? "plan"
          : "default",
    ...(task.mode === "full-access"
      ? { allowDangerouslySkipPermissions: true }
      : {}),
    settingSources: ["user", "project", "local"],
    includePartialMessages: true,
    ...(task.nativeId ? { resume: task.nativeId } : {}),
    ...(task.model ? { model: task.model } : {}),
    ...(mcp
      ? {
          mcpServers: {
            ...(arguments[2].sharedMcp || {}),
            brain: { command: mcp.command, args: mcp.args },
          },
          mcpServersDelivery: "initialize",
        }
      : {}),
    canUseTool: async (name, input, meta) => {
      if (task.mode === "full-access" && name !== "AskUserQuestion")
        return { behavior: "allow", updatedInput: input };
      if (
        name.startsWith("mcp__brain__") &&
        preapprovedTaskTool(name.slice("mcp__brain__".length), task)
      )
        return { behavior: "allow", updatedInput: input };
      if (
        task.mode === "read-only" &&
        ![
          "Read",
          "Glob",
          "Grep",
          "WebSearch",
          "WebFetch",
          "AskUserQuestion",
          "mcp__brain__task_context",
          "mcp__brain__attachment_read",
          "mcp__brain__git_status",
          "mcp__brain__checkpoint_save",
          "mcp__brain__publish_artifact",
        ].includes(name)
      )
        return {
          behavior: "deny",
          message:
            "This turn is read-only; start an edit turn to change files or execute tools",
        };
      if (
        name.startsWith("mcp__brain__") &&
        preapprovedTaskTool(name.slice("mcp__brain__".length), task)
      )
        return { behavior: "allow", updatedInput: input };
      const decision = await approval.ask({
        kind: name === "AskUserQuestion" ? "question" : "native",
        provider: "claude",
        title: name,
        details: { input, toolUseId: meta.toolUseID },
        choices: ["allow-once", "deny"],
      });
      return decision.allow
        ? { behavior: "allow", updatedInput: decision.input || input }
        : { behavior: "deny", message: "Owner denied this tool call" };
    },
  };
  let nativeId = task.nativeId,
    status = "failed",
    quotaRejected = false,
    failure = {};
  async function* prompt() {
    const content = [{ type: "text", text: task.prompt }];
    for (const f of task.attachments || [])
      if (f.mime.startsWith("image/")) {
        const { readFile } = await import("node:fs/promises");
        content.push({
          type: "image",
          source: {
            type: "base64",
            media_type: f.mime,
            data: (await readFile(f.path)).toString("base64"),
          },
        });
      }
    yield {
      type: "user",
      session_id: task.nativeId || "",
      message: { role: "user", content },
      parent_tool_use_id: null,
    };
  }
  let lastContext = 0;
  const native = query({ prompt: prompt(), options });
  try {
    for await (const row of native) {
      if (row.type === "rate_limit_event" && row.rate_limit_info?.status)
        quotaRejected = row.rate_limit_info.status === "rejected";
      if (row.type === "assistant" && row.error)
        failure = nativeQuotaFailure("claude", { code: row.error });
      if (row.type === "rate_limit_event")
        emit({
          type: "provider-usage",
          ...claudeRateLimit(row.rate_limit_info),
        });
      if (row.type === "assistant" && Date.now() - lastContext > 5000) {
        lastContext = Date.now();
        try {
          emit({
            type: "provider-usage",
            provider: "claude",
            context: claudeContext(
              await native.getContextUsage({ detail: "summary" }),
            ),
          });
        } catch {}
      }
      if (row.type === "system" && row.subtype === "init") {
        try {
          emit({
            type: "provider-usage",
            ...claudeStructuredUsage(
              await native.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(
                { skipBehaviors: true },
              ),
            ),
          });
        } catch {}
      }
      if (row.session_id && row.session_id !== nativeId) {
        nativeId = row.session_id;
        emit({ type: "native", id: nativeId });
      }
      if (
        row.type === "stream_event" &&
        row.event?.delta?.type === "text_delta"
      )
        emit({ type: "delta", text: row.event.delta.text });
      if (row.type === "assistant") {
        const text = (row.message?.content || [])
          .filter((x) => x.type === "text")
          .map((x) => x.text)
          .join("\n");
        if (text) emit({ type: "message", text, replace: true });
      }
      if (row.type === "result") {
        status = row.is_error ? "failed" : "completed";
        if (row.result)
          emit({ type: "message", text: row.result, replace: true });
        emit({ type: "usage", usage: row.usage });
      }
    }
    return {
      status: signal.aborted ? "cancelled" : status,
      nativeId,
      ...(status === "failed" && !signal.aborted
        ? quotaRejected
          ? { reason: "quota-exhausted", quotaConfirmed: true }
          : failure
        : {}),
    };
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
