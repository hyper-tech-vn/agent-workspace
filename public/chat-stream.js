const active = new Set(["queued", "running", "waiting-approval"]);
const views = new WeakMap();
const setText = (node, text) => {
  if (node.textContent !== text) node.textContent = text;
};
export function deploymentPresentation(task) {
  const receipt = task.deployment;
  if (!receipt && !task.deploy) return null;
  const labels = {
    "pipeline-running": "Pipeline running",
    "pipeline-waiting": "Pipeline waiting",
    "pipeline-finished": "Pipeline ended",
    "pipeline-succeeded": "Pipeline passed · rollout unverified",
    "rollout-healthy": "Rollout healthy",
    "waiting-approval": "Waiting for release approval",
    "waiting-admission": "Waiting for release capacity",
  };
  return {
    label: receipt
      ? (Object.hasOwn(labels, receipt.status) ? labels[receipt.status] : receipt.status)
      : active.has(task.status) ? "Requested" : "Unverified · no release receipt",
    receipt,
  };
}
export function turnPresentation(task, events = []) {
  let answer = "",
    lastText = -1,
    lastActivity = -1,
    legacyCodexBoundary = false;
  const activities = [],
    artifacts = [],
    handoffs = [];
  for (const row of events) {
    const e = row.event,
      seq = row.seq || 0;
    // Older Codex workers omitted message IDs. Keep text adjacent within a stream
    // and recover a paragraph break at known tool or approval boundaries.
    if (task.provider === "codex" && (
      e.type === "tool-result" ||
      e.type === "approval-resolved" ||
      (e.type === "activity" && e.text === "Codex started the queued follow-up")
    )) legacyCodexBoundary = true;
    if (e.type === "delta") {
      const text = e.text || "";
      if (legacyCodexBoundary && !e.itemId && answer && text.trim() &&
          !(answer.slice(-2) + text.slice(0, 2)).includes("\n\n"))
        answer += "\n\n";
      if (text.trim()) legacyCodexBoundary = false;
      answer += text;
      lastText = seq;
    }
    if (e.type === "message") {
      legacyCodexBoundary = false;
      answer = e.replace
        ? e.text || ""
        : answer + (answer ? "\n\n" : "") + (e.text || "");
      lastText = seq;
    }
    if (e.type === "activity" || e.type === "error") {
      activities.push({
        seq,
        text: e.text || "",
        error: e.type === "error",
        fatal: e.type === "error",
      });
      lastActivity = seq;
    }
    if (e.type === "tool-result") {
      const code = Number.isInteger(e.exitCode) ? e.exitCode : null;
      activities.push({
        seq,
        text: `${e.tool || "Tool"} · ${code === 0 ? "completed" : code === null ? "result received" : "exit " + code}`,
        detail: (e.text || "").slice(-12000),
        error: code !== null && code !== 0,
        finished: true,
      });
      lastActivity = seq;
    }
    if (e.type === "artifact") artifacts.push(e.file);
    if (e.type === "handoff" && e.from !== e.to)
      handoffs.push(
        `${e.from} → ${e.to} · ${e.resumed ? "resumed native session" : "new native session"}`,
      );
  }
  const running = active.has(task.status);
  const phase =
    task.contextImport && task.status === "running"
      ? "Importing conversation context"
      : task.contextImport && task.status === "completed"
        ? "Context imported"
        : task.status === "queued"
      ? "Queued"
      : task.status === "waiting-approval"
        ? "Waiting for your approval"
        : task.status === "running"
          ? answer && lastText > lastActivity
            ? "Responding"
            : activities.at(-1)?.finished
              ? "Thinking"
              : activities.length
                ? "Working"
                : "Thinking"
          : task.status === "completed"
            ? "Reply complete"
            : task.status === "cancelled"
              ? "Stopped"
              : task.status === "uncertain"
                ? "Interrupted · check checkpoint"
                : task.status === "failed"
                  ? "Failed"
                  : task.status;
  return { answer, activities, artifacts, handoffs, running, phase };
}

export function expandQueuedMessages(entry) {
  const { task } = entry;
  const segments = [];
  const seen = new Set();
  let current = { ...entry, events: [] };
  for (const row of entry.events || []) {
    const event = row.event;
    if (event?.type !== "queued-user-message") {
      current.events.push(row);
      continue;
    }
    if (!event.id || !event.text || seen.has(event.id)) continue;
    seen.add(event.id);
    const completedResponse = event.atResult
      ? current.events.findLastIndex((entry) => entry.event?.type === "usage")
      : -1;
    const nextEvents = completedResponse >= 0
      ? current.events.splice(completedResponse + 1)
      : [];
    segments.push({
      ...current,
      segmentEnded: true,
      task: { ...current.task, status: "completed", deploy: false, deployment: undefined },
    });
    current = {
      key: task.id + ":queue:" + event.id,
      task: { ...task, prompt: event.text, files: [], contextImport: false },
      events: nextEvents,
    };
  }
  return [...segments, current];
}

function inline(node, text) {
  const parts = [],
    pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^\s)]+\))/g;
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    parts.push(document.createTextNode(text.slice(start, match.index)));
    const token = match[0];
    let child;
    if (token.startsWith("`")) {
      child = document.createElement("code");
      child.textContent = token.slice(1, -1);
    } else if (token.startsWith("**")) {
      child = document.createElement("strong");
      child.textContent = token.slice(2, -2);
    } else {
      const link = token.match(/^\[([^\]]+)\]\((.+)\)$/);
      let url;
      try {
        url = new URL(link[2], location.origin);
      } catch {}
      if (url && ["https:", "http:"].includes(url.protocol)) {
        child = document.createElement("a");
        child.textContent = link[1];
        child.href = url.href;
        child.target = "_blank";
        child.rel = "noopener noreferrer";
      } else child = document.createTextNode(token);
    }
    parts.push(child);
    start = match.index + token.length;
  }
  parts.push(document.createTextNode(text.slice(start)));
  node.replaceChildren(...parts);
}

function tableCells(line) {
  const cells = [];
  let cell = "";
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && /[\\|]/.test(line[i + 1] || "")) cell += line[++i];
    else if (line[i] === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += line[i];
  }
  cells.push(cell.trim());
  if (line.trimStart().startsWith("|")) cells.shift();
  if (/\|\s*$/.test(line) && cells.at(-1) === "") cells.pop();
  return cells;
}

function tableHeader(header, separator) {
  if (!header.includes("|") || !separator) return null;
  const headers = tableCells(header),
    rules = tableCells(separator);
  if (
    !headers.length ||
    headers.length !== rules.length ||
    !rules.every((rule) => /^:?-+:?$/.test(rule))
  )
    return null;
  return {
    type: "table",
    headers,
    align: rules.map((rule) =>
      rule.endsWith(":") ? (rule.startsWith(":") ? "center" : "right") : "left",
    ),
    rows: [],
  };
}

// Text-only DOM construction: model output never becomes executable HTML.
export function richBlocks(text) {
  const blocks = [];
  let code = null,
    paragraph = [];
  const flush = () => {
    if (paragraph.length) {
      const text = paragraph.join("\n"),
        heading = text.match(/^(#{1,6})\s+([^\n]+)$/);
      blocks.push(
        heading
          ? { type: "heading", level: heading[1].length, text: heading[2] }
          : { type: "text", text },
      );
      paragraph = [];
    }
  };
  const flushCode = () => {
    const { lines, ...block } = code;
    block.text = lines.join("\n");
    blocks.push(block);
    code = null;
  };
  const lines = text.split("\n");
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at];
    if (/^\s*```/.test(line)) {
      if (code) flushCode();
      else {
        flush();
        code = {
          type: "code",
          language: line.trim().slice(3).trim().slice(0, 30),
          lines: [],
        };
      }
    } else if (code) code.lines.push(line);
    else if (tableHeader(line, lines[at + 1])) {
      flush();
      const table = tableHeader(line, lines[++at]);
      while (
        at + 1 < lines.length &&
        lines[at + 1].trim() &&
        lines[at + 1].includes("|") &&
        !/^\s*(?:```|#{1,6}\s|>\s)/.test(lines[at + 1])
      ) {
        const cells = tableCells(lines[++at]);
        table.rows.push(table.headers.map((_, index) => cells[index] || ""));
      }
      blocks.push(table);
    } else if (!line.trim()) flush();
    else if (/^#{1,6}\s+/.test(line)) {
      flush();
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      blocks.push({
        type: "heading",
        level: heading[1].length,
        text: heading[2],
      });
    } else if (/^\s*(?:[-+*]|\d+[.)])\s+/.test(line)) {
      flush();
      const item = line.match(/^\s*([-+*]|\d+[.)])\s+(.*)$/);
      const ordered = /^\d/.test(item[1]);
      const previous = blocks.at(-1);
      if (previous?.type === "list" && previous.ordered === ordered)
        previous.items.push(item[2]);
      else
        blocks.push({
          type: "list",
          ordered,
          start: ordered ? parseInt(item[1], 10) : 1,
          items: [item[2]],
        });
    } else if (/^>\s?/.test(line)) {
      flush();
      blocks.push({ type: "quote", text: line.replace(/^>\s?/, "") });
    } else paragraph.push(line);
  }
  flush();
  if (code) flushCode();
  return blocks;
}
function renderAnswer(node, text) {
  const blocks = richBlocks(text);
  blocks.forEach((block, index) => {
    let child = node.children[index];
    const kind =
      block.type +
      (block.type === "heading"
        ? block.level
        : block.type === "list"
          ? block.ordered
          : "");
    if (child?.dataset.kind !== kind) {
      const fresh = document.createElement(
        block.type === "code"
          ? "section"
          : block.type === "table"
            ? "div"
            : block.type === "heading"
              ? "h" + block.level
              : block.type === "list"
                ? block.ordered
                  ? "ol"
                  : "ul"
                : block.type === "quote"
                  ? "blockquote"
                  : "p",
      );
      fresh.dataset.kind = kind;
      fresh.className =
        block.type === "code"
          ? "code-block"
          : block.type === "table"
            ? "answer-table"
            : block.type === "heading"
              ? "answer-heading"
              : block.type === "list"
                ? "answer-list"
                : block.type === "quote"
                  ? "answer-quote"
                  : "answer-paragraph";
      if (child) child.replaceWith(fresh);
      else node.append(fresh);
      child = fresh;
      if (block.type === "code") {
        const header = document.createElement("header"),
          language = document.createElement("span"),
          copy = document.createElement("button"),
          pre = document.createElement("pre"),
          code = document.createElement("code");
        copy.type = "button";
        copy.textContent = "Copy code";
        copy.addEventListener("click", async () => {
          await navigator.clipboard.writeText(code.textContent);
          copy.textContent = "Copied";
          setTimeout(() => {
            if (copy.isConnected) copy.textContent = "Copy code";
          }, 1500);
        });
        header.append(language, copy);
        pre.append(code);
        child.append(header, pre);
      }
    }
    const signature = JSON.stringify(block);
    if (child._signature === signature) return;
    child._signature = signature;
    if (block.type === "code") {
      child.querySelector("header span").textContent = block.language || "Code";
      child.querySelector("code").textContent = block.text;
    } else if (block.type === "table") {
      child.tabIndex = 0;
      child.setAttribute("role", "region");
      child.setAttribute("aria-label", "Response table");
      const table = document.createElement("table"),
        head = document.createElement("thead"),
        body = document.createElement("tbody");
      for (const [index, values] of [block.headers, ...block.rows].entries()) {
        const row = document.createElement("tr");
        values.forEach((value, column) => {
          const cell = document.createElement(index === 0 ? "th" : "td");
          if (index === 0) cell.scope = "col";
          cell.className = "align-" + block.align[column];
          inline(cell, value);
          row.append(cell);
        });
        (index === 0 ? head : body).append(row);
      }
      table.append(head, body);
      child.replaceChildren(table);
    } else if (block.type === "list") {
      if (block.ordered) child.start = block.start;
      child.replaceChildren(
        ...block.items.map((text) => {
          const item = document.createElement("li");
          inline(item, text);
          return item;
        }),
      );
    } else inline(child, block.text);
  });
  while (node.children.length > blocks.length) node.lastElementChild.remove();
}

const nearBottom = (node) =>
  node.scrollHeight - node.scrollTop - node.clientHeight < 90;
function entrance(node) {
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
    node.animate(
      [
        { opacity: 0, transform: "translateY(8px)" },
        { opacity: 1, transform: "translateY(0)" },
      ],
      { duration: 180, easing: "cubic-bezier(.2,.7,.2,1)" },
    );
}
function follow(view) {
  if (!view.following || !view.container.isConnected) return;
  view.programmatic = true;
  view.container.scrollTop = view.container.scrollHeight;
  view.expectedScrollTop = view.container.scrollTop;
  requestAnimationFrame(() => {
    view.programmatic = false;
  });
}
function reveal(turn, text, streaming, view) {
  turn.target = text;
  if (
    !streaming ||
    document.hidden ||
    matchMedia("(prefers-reduced-motion: reduce)").matches ||
    !text.startsWith(turn.shown || "") ||
    text.length - (turn.shown || "").length > 2000
  ) {
    cancelAnimationFrame(turn.frame);
    turn.frame = 0;
    turn.shown = text;
    renderAnswer(turn.answer, text);
    return;
  }
  if (turn.frame || turn.shown === text) return;
  const step = () => {
    if (!turn.answer.isConnected) {
      turn.frame = 0;
      return;
    }
    const remaining = turn.target.length - (turn.shown || "").length;
    let end = Math.min(
      turn.target.length,
      (turn.shown || "").length + Math.max(3, Math.ceil(remaining / 7)),
    );
    const last = turn.target.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end++;
    turn.shown = turn.target.slice(0, end);
    renderAnswer(turn.answer, turn.shown);
    follow(view);
    turn.frame = end < turn.target.length ? requestAnimationFrame(step) : 0;
  };
  turn.frame = requestAnimationFrame(step);
}

export function updateTranscript(
  container,
  { task, detail, pendingSend, connection },
  { el, button, fileCard, earlierActivity },
) {
  let view = views.get(container);
  if (!view) {
    view = { container, turns: new Map(), following: true };
    views.set(container, view);
    container.addEventListener(
      "scroll",
      () => {
        const expected = Math.min(
          view.expectedScrollTop || 0,
          Math.max(0, container.scrollHeight - container.clientHeight),
        );
        if (view.programmatic && container.scrollTop < expected - 2)
          view.following = false;
        else if (!view.programmatic) view.following = nearBottom(container);
        view.jump.hidden = view.following;
      },
      { passive: true },
    );
    container.addEventListener(
      "wheel",
      (event) => {
        if (event.deltaY < 0) {
          view.following = false;
          view.programmatic = false;
          view.jump.hidden = false;
        }
      },
      { passive: true },
    );
    let touchY;
    container.addEventListener(
      "touchstart",
      (event) => {
        touchY = event.touches[0]?.clientY;
      },
      { passive: true },
    );
    container.addEventListener(
      "touchmove",
      (event) => {
        if (event.touches[0]?.clientY > touchY) {
          view.following = false;
          view.programmatic = false;
          view.jump.hidden = false;
        }
      },
      { passive: true },
    );
    view.jump = button(
      "↓ Latest",
      () => {
        view.following = true;
        view.jump.hidden = true;
        follow(view);
      },
      { class: "jump-latest", "aria-label": "Jump to latest message" },
    );
    view.jump.hidden = true;
    view.resize = new ResizeObserver(() => follow(view));
    view.resize.observe(container);
  }
  const chain = task
    ? (detail?.history || [{ task, events: detail?.events || [] }]).flatMap(expandQueuedMessages)
    : [];
  const wanted = new Set(chain.map((t) => t.key || t.task.id));
  if (pendingSend && !wanted.has(pendingSend.id)) {
    wanted.add(pendingSend.id);
    chain.push({
      task: {
        ...pendingSend,
        status: pendingSend.failed
          ? "unconfirmed"
          : pendingSend.acknowledged
            ? "queued"
            : "sending",
      },
      events: [],
      optimistic: true,
    });
  }
  for (const [id, turn] of view.turns)
    if (!wanted.has(id)) {
      cancelAnimationFrame(turn.frame);
      view.resize.unobserve(turn.node);
      turn.node.remove();
      view.turns.delete(id);
    }
  let previous = null;
  for (const entry of chain) {
    const item = entry.task,
      model = turnPresentation(item, entry.events);
    const key = entry.key || item.id;
    let turn = view.turns.get(key);
    if (!turn) {
      const prompt = el("article", { class: "user-message" }),
        inputs = el("div", { class: "files-row turn-inputs" }),
        earlier = button("View earlier activity", () =>
          earlierActivity(item, turn.entry),
        ),
        handoffs = el("div", { class: "turn-handoffs" }),
        artifacts = el("div", { class: "files-row turn-artifacts" });
      const activityLabel = el("span", { class: "activity-label" }),
        activityBody = el("div", { class: "activity-body" }),
        activity = el(
          "details",
          { class: "activity-disclosure" },
          el(
            "summary",
            {},
            el("span", { class: "activity-orbit", "aria-hidden": "true" }),
            activityLabel,
          ),
          activityBody,
        );
      const answer = el("div", { class: "answer" }),
        name = el("small", { class: "agent-name" }),
        copy = button(
          "Copy",
          async () => {
            await navigator.clipboard.writeText(turn.target || "");
            copy.textContent = "Copied";
            setTimeout(() => {
              if (copy.isConnected) copy.textContent = "Copy";
            }, 1500);
          },
          { class: "copy", "aria-label": "Copy response" },
        );
      const agent = el(
        "article",
        { class: "agent-message" },
        el(
          "header",
          { class: "agent-message-header" },
          el("span", { class: "agent-mark", "aria-hidden": "true" }, "◈"),
          name,
          copy,
        ),
        answer,
      );
      const phase = el("span", { class: "phase-label" }),
        elapsed = el("span", {
          class: "phase-elapsed",
          "aria-hidden": "true",
          "data-started": item.created,
        }),
        hint = el("span", { class: "phase-hint" }),
        status = el(
          "div",
          { class: "turn-status", role: "status", "aria-live": "polite" },
          el("span", { class: "status-indicator", "aria-hidden": "true" }),
          phase,
          elapsed,
        ),
        error = el("p", { class: "turn-error error" }),
        deployment = el("details", { class: "turn-deployment" });
      const node = el(
        "section",
        { class: "chat-turn", "data-turn": key },
        prompt,
        inputs,
        earlier,
        handoffs,
        activity,
        agent,
        artifacts,
        deployment,
        error,
        status,
        hint,
      );
      turn = {
        node,
        prompt,
        inputs,
        earlier,
        handoffs,
        activity,
        activityLabel,
        activityBody,
        agent,
        answer,
        name,
        phase,
        status,
        elapsed,
        hint,
        error,
        deployment,
        artifacts,
        shown: "",
      };
      view.turns.set(key, turn);
      view.resize.observe(node);
      entrance(node);
    }
    if (
      previous
        ? previous.nextElementSibling !== turn.node
        : container.firstElementChild !== turn.node
    )
      container.insertBefore(
        turn.node,
        previous ? previous.nextElementSibling : container.firstElementChild,
      );
    previous = turn.node;
    turn.entry = entry;
    turn.node.dataset.provider = item.provider || "codex";
    setText(
      turn.agent.querySelector(".agent-mark"),
      { codex: ">_", claude: "✳︎", antigravity: "✦" }[item.provider] || "◈",
    );
    turn.prompt.hidden = Boolean(item.contextImport);
    setText(turn.prompt, item.contextImport ? "" : item.prompt || "");
    setText(
      turn.name,
      { codex: "Codex", claude: "Claude", antigravity: "Antigravity" }[
        item.provider
      ] ||
        item.provider ||
        "Agent",
    );
    const filesKey = JSON.stringify(item.files || []);
    if (turn.filesKey !== filesKey) {
      turn.inputs.replaceChildren(...(item.files || []).map(fileCard));
      turn.filesKey = filesKey;
    }
    turn.earlier.hidden = !entry.eventsTruncated;
    const handoffKey = JSON.stringify(model.handoffs);
    if (turn.handoffKey !== handoffKey) {
      turn.handoffs.replaceChildren(
        ...model.handoffs.map((text) =>
          el("p", { class: "task-status" }, text),
        ),
      );
      turn.handoffKey = handoffKey;
    }
    turn.activity.hidden = !model.activities.length;
    turn.activity.classList.toggle("is-active", model.running);
    setText(
      turn.activityLabel,
      model.running
        ? model.activities.at(-1)?.text || "Working"
        : `${model.activities.length} activity updates`,
    );
    const activitiesKey = JSON.stringify(model.activities);
    if (turn.activitiesKey !== activitiesKey) {
      const visible = model.activities.slice(-80),
        nodes = [];
      if (model.activities.length > 80)
        nodes.push(
          button("View earlier activity", () =>
            earlierActivity(item, { events: [{ seq: visible[0].seq }] }),
          ),
        );
      for (const activity of visible) {
        const key = String(activity.seq),
          signature = JSON.stringify(activity);
        let node = turn.activityBody.querySelector(`[data-activity="${key}"]`);
        if (!node || node._signature !== signature) {
          node = activity.detail
            ? el(
                "details",
                { class: "tool-output" },
                el(
                  "summary",
                  { class: activity.error ? "error" : "" },
                  activity.text,
                ),
                el("pre", {}, activity.detail),
              )
            : el("p", { class: activity.error ? "error" : "" }, activity.text);
          node.dataset.activity = key;
          node._signature = signature;
        }
        nodes.push(node);
      }
      nodes.forEach((node, index) => {
        if (turn.activityBody.children[index] !== node)
          turn.activityBody.insertBefore(
            node,
            turn.activityBody.children[index] || null,
          );
      });
      while (turn.activityBody.children.length > nodes.length)
        turn.activityBody.lastElementChild.remove();
      turn.activitiesKey = activitiesKey;
    }
    const loading = !!task && !detail && !entry.optimistic;
    turn.agent.hidden = !model.answer && !loading;
    turn.agent.classList.toggle("is-streaming", model.phase === "Responding");
    turn.answer.classList.toggle("answer-skeleton", loading);
    if (loading) {
      if (!turn.answer.querySelector(".skeleton-line"))
        turn.answer.replaceChildren(
          ...[1, 2, 3].map(() =>
            el("span", { class: "skeleton-line", "aria-hidden": "true" }),
          ),
        );
    } else reveal(turn, model.answer, model.phase === "Responding", view);
    const artifactsKey = JSON.stringify(model.artifacts);
    if (turn.artifactsKey !== artifactsKey) {
      turn.artifacts.replaceChildren(...model.artifacts.map(fileCard));
      turn.artifactsKey = artifactsKey;
    }
    const release = deploymentPresentation(item);
    const deploymentKey = JSON.stringify(release);
    if (turn.deploymentKey !== deploymentKey) {
      turn.deployment.replaceChildren(
        ...(release
          ? [
              el("summary", {}, "Deployment · " + release.label),
              ...(release.receipt?.kind === "github-pipeline" &&
                /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(release.receipt.url)
                ? [el("a", { href: release.receipt.url, target: "_blank", rel: "noopener noreferrer" }, "Open pipeline")]
                : []),
              ...(release.receipt ? [el(
                "pre",
                { class: "file-preview" },
                JSON.stringify(release.receipt, null, 2),
              )] : []),
            ]
          : []),
      );
      turn.deploymentKey = deploymentKey;
    }
    turn.deployment.hidden = !release;
    turn.status.hidden = Boolean(entry.segmentEnded);
    turn.hint.hidden = Boolean(entry.segmentEnded);
    turn.status.dataset.phase = item.status;
    turn.status.classList.toggle(
      "is-active",
      loading || model.running || item.status === "sending",
    );
    setText(
      turn.phase,
      loading
        ? "Loading conversation"
        : item.status === "unconfirmed"
          ? "Delivery unconfirmed · checking history"
          : item.status === "sending"
            ? connection === "live"
              ? "Sending…"
              : "Waiting for connection"
            : model.phase,
    );
    turn.elapsed.hidden = !model.running;
    setText(
      turn.hint,
      model.running
        ? "Running on your machine · you can close this page"
        : item.status === "uncertain"
          ? "Inspect the checkpoint before continuing. No action was replayed."
          : "",
    );
    turn.hint.className = "phase-hint";
    const latestError = model.activities.filter((a) => a.fatal).at(-1)?.text;
    setText(turn.error, latestError || "");
    turn.error.hidden = !latestError;
  }
  container.append(view.jump);
  requestAnimationFrame(() => follow(view));
}

export function disposeTranscript(container) {
  const view = views.get(container);
  if (!view) return;
  view.resize.disconnect();
  for (const turn of view.turns.values()) cancelAnimationFrame(turn.frame);
  views.delete(container);
}

export function refreshElapsedTimes() {
  for (const label of document.querySelectorAll(
    "[data-started]:not([hidden])",
  )) {
    const seconds = Math.max(
      0,
      Math.floor((Date.now() - Number(label.dataset.started)) / 1000),
    );
    label.textContent =
      seconds < 60
        ? `${seconds}s`
        : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  }
}
