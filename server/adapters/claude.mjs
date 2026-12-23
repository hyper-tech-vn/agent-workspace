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
// This version is verified to schedule stream-json input with priority "later".
function supportsLater(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:$|[ +])/.exec(version || "");
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  return (
    major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 352)))
  );
}
export async function claudeTurn(
  task,
  cwd,
  { emit, approval, signal, mcp, receiveFollowUp },
) {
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
    settingSources: task.contextImport ? [] : ["user", "project", "local"],
    ...(task.contextImport ? { tools: [] } : {}),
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
    failure = {},
    queueReady = false,
    finished = false,
    currentText = "",
    completedText = "";
  const pending = new Set();
  const queued = new Map();
  const publishQueue = () =>
    emit({
      type: "native-queue-items",
      items: [...queued].slice(0, 16).map(([id, prompt]) => ({ id, prompt: prompt.slice(0, 8000) })),
    });
  const startQueuedMessage = (id, atResult = false) => {
    const text = queued.get(id);
    if (!queued.delete(id)) return false;
    emit({ type: "queued-user-message", id, text, ...(atResult ? { atResult: true } : {}) });
    publishQueue();
    completedText = "";
    return true;
  };
  const renderCurrent = (text) => {
    currentText = text;
    emit({
      type: "message",
      text: completedText ? completedText + "\n\n" + text : text,
      replace: true,
    });
  };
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
    if (!receiveFollowUp) return;
    while (!finished && !signal.aborted) {
      const request = queueReady ? receiveFollowUp() : null;
      if (!request) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      const { requestId, prompt, acknowledge } = request;
      if (request.action && request.action !== "add") {
        acknowledge({
          error: "Claude Agent SDK does not expose this queue action",
        });
        continue;
      }
      pending.add(requestId);
      queued.set(requestId, prompt);
      yield {
        type: "user",
        uuid: requestId,
        session_id: nativeId || "",
        message: { role: "user", content: [{ type: "text", text: prompt }] },
        parent_tool_use_id: null,
        priority: "later",
      };
      if (!finished && !signal.aborted) {
        publishQueue();
        emit({
          type: "activity",
          text: "Sent to the Claude queue: " + prompt.slice(0, 500),
        });
        acknowledge({ queuedSubmissionId: requestId });
      }
    }
  }
  let lastContext = 0;
  const native = query({ prompt: prompt(), options });
  try {
    for await (const row of native) {
      const started =
        row.user_message_uuid ||
        (row.type === "user" && row.isReplay ? row.uuid : null);
      const confirmedWithoutStart = row.type === "result" &&
        [started, ...(row.user_message_uuids || [])].some((id) => queued.has(id));
      if (row.type !== "result" && startQueuedMessage(started)) currentText = "";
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
        if (
          receiveFollowUp &&
          !queueReady &&
          supportsLater(row.claude_code_version)
        ) {
          queueReady = true;
          emit({ type: "native-queue-ready" });
        }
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
      ) {
        const text = row.event.delta.text;
        emit({
          type: "delta",
          text: !currentText && completedText ? "\n\n" + text : text,
        });
        currentText += text;
      }
      if (row.type === "assistant") {
        const text = (row.message?.content || [])
          .filter((x) => x.type === "text")
          .map((x) => x.text)
          .join("\n");
        if (text) renderCurrent(text);
      }
      if (row.type === "result") {
        status = row.is_error ? "failed" : "completed";
        if (confirmedWithoutStart) {
          for (const id of new Set([started, ...(row.user_message_uuids || [])]))
            startQueuedMessage(id, true);
        }
        if (row.result || (confirmedWithoutStart && currentText))
          renderCurrent(row.result || currentText);
        if (currentText)
          completedText = completedText
            ? completedText + "\n\n" + currentText
            : currentText;
        currentText = "";
        emit({ type: "usage", usage: row.usage });
        for (const id of row.user_message_uuids || []) {
          pending.delete(id);
        }
        pending.delete(row.user_message_uuid);
        if (receiveFollowUp && !pending.size) {
          finished = true;
          break;
        }
      }
    }
    if (pending.size && !signal.aborted)
      throw Error(
        "Claude disconnected before finishing accepted follow-ups; inspect the native session",
      );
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
    finished = true;
    if (receiveFollowUp) native.close();
    signal.removeEventListener("abort", abort);
  }
}
