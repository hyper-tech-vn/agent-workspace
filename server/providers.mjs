import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export const providers = {
  codex: {
    name: "Codex",
    command: "codex",
    capabilities: {
      resume: true,
      stream: true,
      attachments: false,
      interactiveApproval: false,
    },
  },
  claude: {
    name: "Claude Code",
    command: "claude",
    capabilities: {
      resume: true,
      stream: true,
      attachments: false,
      interactiveApproval: false,
    },
  },
  antigravity: {
    name: "Antigravity",
    command: "agy",
    capabilities: {
      resume: true,
      stream: true,
      attachments: false,
      interactiveApproval: false,
    },
  },
};
export function invocation(task) {
  const readOnly = task.mode === "read-only";
  const full = task.mode === "full-access";
  const sandbox = full
    ? "danger-full-access"
    : readOnly
      ? "read-only"
      : "workspace-write";
  if (task.provider === "codex") {
    if (task.nativeId)
      return {
        command: "codex",
        args: [
          "exec",
          "--sandbox",
          sandbox,
          ...(full ? ["-c", 'approval_policy="never"'] : []),
          "resume",
          task.nativeId,
          "--json",
          "--skip-git-repo-check",
          ...(task.model ? ["--model", task.model] : []),
          "-",
        ],
      };
    return {
      command: "codex",
      args: [
        "exec",
        "--json",
        "--no-subagents",
        "--skip-git-repo-check",
        "--sandbox",
        sandbox,
        ...(full ? ["-c", 'approval_policy="never"'] : []),
        "--model",
        task.model || "gpt-6.2-sol",
        "-",
      ],
    };
  }
  if (task.provider === "claude")
    return {
      command: "claude",
      args: [
        "--print",
        "--verbose",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--permission-mode",
        full ? "bypassPermissions" : readOnly ? "plan" : "acceptEdits",
        ...(task.nativeId ? ["--resume", task.nativeId] : []),
        ...(task.model ? ["--model", task.model] : []),
      ],
    };
  if (task.provider === "antigravity")
    return {
      command: "agy",
      args: [
        "--output-format",
        "stream-json",
        "--input-format",
        "stream-json",
        ...(full ? ["--dangerously-skip-permissions"] : ["--sandbox"]),
        "--mode",
        full ? "auto" : readOnly ? "plan" : "accept-edits",
        ...(task.nativeId ? ["--conversation", task.nativeId] : []),
        ...(task.model ? ["--model", task.model] : []),
        "--print=",
      ],
    };
  throw Error("Unsupported provider");
}
export function project(provider, row) {
  if (provider === "codex") {
    if (row.type === "thread.started")
      return [{ type: "native", id: row.thread_id }];
    if (row.type === "item.completed" && row.item?.type === "agent_message")
      return [{ type: "message", text: row.item.text || "" }];
    if (row.type === "item.started" && row.item?.type === "command_execution")
      return [{ type: "activity", text: "Running a native tool" }];
    if (row.type === "turn.failed" || row.type === "error")
      return [
        {
          type: "error",
          text: row.error?.message || row.message || "Native turn failed",
        },
      ];
    if (row.type === "turn.completed")
      return [{ type: "usage", usage: row.usage }];
  }
  if (provider === "claude") {
    if (row.type === "system" && row.session_id)
      return [{ type: "native", id: row.session_id }];
    if (
      row.type === "stream_event" &&
      row.event?.type === "content_block_delta" &&
      row.event.delta?.type === "text_delta"
    )
      return [{ type: "delta", text: row.event.delta.text }];
    if (row.type === "assistant")
      return [
        {
          type: "message",
          text: (row.message?.content || [])
            .filter((c) => c.type === "text")
            .map((c) => c.text)
            .join("\n"),
          replace: true,
        },
      ];
    if (row.type === "result")
      return [
        { type: "native", id: row.session_id },
        ...(row.is_error
          ? [{ type: "error", text: row.result || "Native turn failed" }]
          : typeof row.result === "string" && row.result.trim()
            ? [{ type: "message", text: row.result, replace: true }]
            : []),
        { type: "usage", usage: row.usage },
      ];
  }
  if (provider === "antigravity") {
    if (row.event === "init" && row.conversation_id)
      return [{ type: "native", id: row.conversation_id }];
    if (
      row.event === "step_update" &&
      row.step_update?.step_type === "tool" &&
      row.step_update.state === "ACTIVE"
    )
      return [
        {
          type: "activity",
          text: "Native tool: " + (row.step_update.tool_name || "tool"),
        },
      ];
    if (
      row.event === "step_update" &&
      row.step_update?.step_type === "agent_response" &&
      row.step_update.text_delta
    )
      return [{ type: "delta", text: row.step_update.text_delta }];
    if (row.event === "result") {
      const result = row.result || {},
        text =
          result.response ||
          (result.structured_output
            ? JSON.stringify(result.structured_output, null, 2)
            : "");
      return [
        { type: "native", id: result.conversation_id },
        ...(text ? [{ type: "message", text, replace: true }] : []),
        ...(result.status?.toUpperCase() !== "SUCCESS"
          ? [{ type: "error", text: result.error || "Native turn failed" }]
          : !text.trim()
            ? [
                {
                  type: "error",
                  text: "Native CLI returned no final response. Inspect its history before continuing; nothing was replayed.",
                },
              ]
            : []),
        { type: "usage", usage: result.usage },
      ];
    }
  }
  return [];
}
export function runNative(task, cwd, event) {
  const { command, args } = invocation(task);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("WORKSPACE_") && key !== "NODE_ENV",
    ),
  );
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let nativeId = task.nativeId || null,
    failed = false,
    finished = false,
    bytes = 0;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    bytes += Buffer.byteLength(line);
    if (bytes > 16 * 1024 * 1024) {
      failed = true;
      child.kill("SIGTERM");
      event({
        type: "error",
        text: "Turn output exceeded 16 MiB. Inspect native history.",
      });
      return;
    }
    try {
      const row = JSON.parse(line);
      // One turn per process: let the native stream drain before sending EOF.
      if (task.provider === "antigravity" && row.event === "result")
        child.stdin.end();
      for (const item of project(task.provider, row)) {
        if (item.type === "native" && item.id) nativeId = item.id;
        if (item.type === "error") failed = true;
        event(item);
      }
    } catch {
      /* Ignore non-protocol startup lines. */
    }
  });
  // Raw stderr can include native paths/settings. Keep it on the runner only.
  child.stderr.on("data", () => {});
  const done = new Promise((resolve) => {
    const complete = (status, message) => {
      if (finished) return;
      finished = true;
      event({
        type: "status",
        status,
        nativeId,
        ...(message ? { message } : {}),
      });
      resolve({ status, nativeId });
    };
    child.once("error", () =>
      complete(
        "failed",
        "Cannot start the native CLI. Check installation and login on the runner.",
      ),
    );
    child.once("close", (code) =>
      complete(
        code === 0 && !failed ? "completed" : "failed",
        code === 0
          ? undefined
          : "Native CLI stopped. Check its local login, permissions and history.",
      ),
    );
  });
  child.stdin.on("error", () => {});
  if (task.provider === "antigravity") {
    child.stdin.write(
      JSON.stringify({ event: "user", message: { content: task.prompt } }) +
        "\n",
    );
  } else child.stdin.end(task.prompt);
  return {
    done,
    stop() {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!finished) child.kill("SIGKILL");
      }, 3000).unref();
    },
  };
}
