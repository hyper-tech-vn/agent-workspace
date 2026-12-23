import { codexPolicy, fullAccess } from "../permissions.mjs";
import { nativeQuotaFailure } from "../provider-routing.mjs";
import { preapprovedTaskTool } from "./trusted-tools.mjs";
import { codexUsage } from "../usage.mjs";
import { Rpc } from "./rpc.mjs";
export async function codexTurn(
  task,
  cwd,
  { emit, approval, signal, mcp, receiveFollowUp },
) {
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
    settled = false,
    receiveTimer,
    drainTimer,
    lastOutcome;
  const followUps = new Map();
  let sendingFollowUp = false;
  let waitForDrain;
  let queueRevision = 0;
  const readQueue = () =>
    rpc.call("thread/queue/list", { threadId, limit: 16 }, 3500);
  const textInput = (input) =>
    input?.filter((item) => item.type === "text").map((item) => item.text).join("\n") || "";
  const editableInput = (input) =>
    input?.length === 1 &&
    input[0]?.type === "text" &&
    typeof input[0].text === "string" &&
    input[0].text.length <= 8000;
  const refreshQueue = async (trackExisting = false) => {
    const revision = ++queueRevision;
    const { data, nextCursor } = await readQueue();
    if (revision !== queueRevision || settled) return;
    if (trackExisting)
      for (const item of data)
        if (item.clientUserMessageId) followUps.set(item.clientUserMessageId, textInput(item.input));
    emit({
      type: "native-queue-items",
      complete: !nextCursor,
      items: data.map(({ id, input }) => ({
        id,
        prompt:
          input
            ?.filter((item) => item.type === "text")
            .map((item) => item.text)
            .join("\n")
            .slice(0, 8000) || "Attachment",
        editable: editableInput(input),
      })),
    });
  };
  const changeQueue = async ({
    action,
    queuedSubmissionId,
    prompt,
    offset,
    requestId,
  }) => {
    const { data, nextCursor } = await readQueue();
    const index = data.findIndex((item) => item.id === queuedSubmissionId);
    if (index < 0)
      throw Error("Codex has already started or removed this message");
    const item = data[index];
    if (action === "edit") {
      if (!editableInput(item.input))
        throw Error("This native message cannot be edited from Brain");
      await rpc.call(
        "thread/queue/update",
        {
          threadId,
          queuedSubmissionId,
          input: [{ type: "text", text: prompt }],
        },
        7000,
      );
      if (item.clientUserMessageId) followUps.set(item.clientUserMessageId, prompt);
    } else if (action === "steer") {
      const expectedTurnId = turnId;
      if (!expectedTurnId || lastOutcome || settled || signal.aborted ||
          !editableInput(item.input))
        throw Error("This message needs a steerable active Codex turn");

      // Codex exposes separate delete and steer operations. Record the text
      // before deleting so a disconnect cannot lose the user's message.
      const text = item.input[0].text;
      emit({ type: "activity", text: "Steer requested: " + text });
      const { deleted } = await rpc.call(
        "thread/queue/delete",
        { threadId, queuedSubmissionId },
        7000,
      );
      if (!deleted)
        throw Error("Codex has already started or removed this message");
      followUps.delete(item.clientUserMessageId);
      if (signal.aborted)
        throw Error("The turn was stopped. The message is saved in chat activity.");

      let receipt;
      try {
        receipt = await rpc.call("turn/steer", {
          threadId,
          expectedTurnId,
          clientUserMessageId: requestId,
          input: item.input,
        }, 7000);
      } catch (error) {
        if (typeof error.code !== "number")
          throw Error("Codex did not confirm steer. Check chat activity before resending.");
        if (settled || signal.aborted)
          throw Error("Codex rejected steer. The message is saved in chat activity.");
        const clientUserMessageId = item.clientUserMessageId || requestId;
        followUps.set(clientUserMessageId, text);
        let restoredId;
        try {
          const { queuedSubmission } = await rpc.call("thread/queue/add", {
            threadId,
            input: item.input,
            clientUserMessageId,
            responsesapiClientMetadata: item.responsesapiClientMetadata,
          }, 7000);
          if (queuedSubmission?.clientUserMessageId !== clientUserMessageId || !queuedSubmission.id)
            throw Error("Missing queue receipt");
          restoredId = queuedSubmission.id;
        } catch {
          followUps.delete(clientUserMessageId);
          throw Error("Codex rejected steer and did not confirm requeueing. Check chat activity before resending.");
        }
        emit({ type: "activity", text: "Codex rejected steer and restored the queued message" });
        return { queuedSubmissionId: restoredId, steered: false };
      }
      if (receipt?.turnId !== expectedTurnId)
        throw Error("Codex did not confirm steer. Check chat activity before resending.");
      emit({ type: "queued-user-message", id: requestId, text });
      emittedText = false;
      emit({ type: "activity", text: "Sent queued message to the active Codex turn" });
      return { queuedSubmissionId, steered: true };
    } else if (action === "remove") {
      const { deleted } = await rpc.call(
        "thread/queue/delete",
        { threadId, queuedSubmissionId },
        7000,
      );
      if (!deleted)
        throw Error("Codex has already started or removed this message");
      followUps.delete(item.clientUserMessageId);
    } else {
      const target = index + offset;
      if (nextCursor || target < 0 || target >= data.length)
        throw Error("This queued message cannot be moved there");
      const queuedSubmissionIds = data.map(({ id }) => id);
      [queuedSubmissionIds[index], queuedSubmissionIds[target]] = [
        queuedSubmissionIds[target],
        queuedSubmissionIds[index],
      ];
      await rpc.call(
        "thread/queue/reorder",
        { threadId, queuedSubmissionIds },
        7000,
      );
    }
    return { queuedSubmissionId };
  };

  const streamed = new Set();
  let emittedText = false;
  const result = new Promise((resolve, reject) => {
    waitForDrain = () => {
      clearTimeout(drainTimer);
      if (!lastOutcome || settled) return;
      if (
        lastOutcome.status !== "completed" ||
        (!sendingFollowUp && !followUps.size)
      ) {
        settled = true;
        resolve(lastOutcome);
        return;
      }
      drainTimer = setTimeout(() => {
        settled = true;
        reject(
          Error(
            "Codex did not start the accepted follow-up; reconcile the native queue",
          ),
        );
      }, 15000);
    };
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
      if (row.method === "thread/queue/changed" && receiveTimer && !settled)
        void refreshQueue().catch(() => {});
      if (row.method === "turn/started") {
        clearTimeout(drainTimer);
        lastOutcome = null;
        turnId = p.turn?.id;
      }
      if (
        ["item/started", "item/completed"].includes(row.method) &&
        p.item?.type === "userMessage" &&
        followUps.has(p.item.clientId)
      ) {
        const text = textInput(p.item.content) || followUps.get(p.item.clientId);
        followUps.delete(p.item.clientId);
        if (text) {
          emit({ type: "queued-user-message", id: p.item.clientId, text });
          emittedText = false;
        }
        emit({ type: "activity", text: "Codex started the queued follow-up" });
      }
      if (row.method === "item/agentMessage/delta" && p.delta) {
        const beginsMessage = p.itemId && !streamed.has(p.itemId);
        if (p.itemId) streamed.add(p.itemId);
        emit({
          type: "delta",
          itemId: p.itemId,
          text: beginsMessage && emittedText ? "\n\n" + p.delta : p.delta,
        });
        emittedText = true;
      }
      if (
        row.method === "item/completed" &&
        p.item?.type === "agentMessage" &&
        !streamed.has(p.item.id) &&
        p.item.text
      ) {
        emit({ type: "message", text: p.item.text });
        emittedText = true;
      }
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
        const t = p.turn;
        lastOutcome = {
          status:
            t?.status === "completed"
              ? "completed"
              : t?.status === "interrupted"
                ? "cancelled"
                : "failed",
          nativeId: threadId,
          error: t?.error?.message,
          ...nativeQuotaFailure("codex", t?.error),
        };
        waitForDrain();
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
    if (task.contextImport) permissions.approvalPolicy = "never";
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
    if (receiveFollowUp && !settled) {
      void refreshQueue(true).then(
        () => {
          if (settled || signal.aborted) return;
          emit({ type: "native-queue-ready", steer: true });
          receiveTimer = setInterval(async () => {
            if (settled || signal.aborted || sendingFollowUp || lastOutcome)
              return;
            const request = receiveFollowUp();
            if (!request) return;
            const { requestId, prompt, acknowledge, action = "add" } = request;
            sendingFollowUp = true;
            try {
              if (action !== "add") {
                acknowledge(await changeQueue(request));
                return;
              }
              followUps.set(requestId, prompt);
              const { queuedSubmission } = await rpc.call(
                "thread/queue/add",
                {
                  threadId,
                  clientUserMessageId: requestId,
                  input: [{ type: "text", text: prompt }],
                },
                10000,
              );
              if (
                !queuedSubmission?.id ||
                queuedSubmission.clientUserMessageId !== requestId
              )
                throw Error(
                  "Codex did not return a receipt for this follow-up",
                );
              emit({
                type: "activity",
                text: "Queued in Codex: " + prompt.slice(0, 500),
              });
              acknowledge({ queuedSubmissionId: queuedSubmission.id });
            } catch (error) {
              if (action === "add") followUps.delete(requestId);
              acknowledge({ error: error.message });
            } finally {
              sendingFollowUp = false;
              if (!settled) {
                void refreshQueue().catch(() => {});
                waitForDrain();
              }
            }
          }, 100);
        },
        () => {},
      );
    }
    return await result;
  } finally {
    clearInterval(receiveTimer);
    clearTimeout(drainTimer);
    signal.removeEventListener("abort", abort);
    settled = true;
    rpc.close();
  }
}
