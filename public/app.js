import { composerIcon, resizePrompt, dictationButton } from "./composer.js";
import { conversations, conversationTitle } from "./conversations.js";
import { openSettings } from "./settings.js";
import {
  readOutbox,
  saveOutbox,
  clearOutbox,
  recoveryControls,
} from "./recovery.js";
import { profileWidget } from "./profile.js";
import { usageWidget } from "./usage.js";
import {
  fileCard,
  approvalCard,
  openWorkspace,
  openBrowser,
} from "./panels.js";
const root = document.querySelector("#app");
const state = {
  runners: [],
  tasks: [],
  selected: localStorage.getItem("workspace.chat") || "",
  detail: null,
  connection: "connecting",
  busy: false,
  authenticated: false,
  loginMethod: "password",
  name: "Agent Workspace",
  archiveUrl: "",
  owner: "",
};
let source,
  retry,
  syncing = false,
  pending = false,
  refreshTimer;
let agentDetailsOpen = false;
const drafts = new Map();
const fileDrafts = new Map();
let selectedFiles = [],
  recoveryRequested = false;
let lastRenderedView = null;
const viewSignature = () =>
  JSON.stringify([state, localStorage.getItem("workspace.pending")]);
function refreshRelativeTimes() {
  for (const label of document.querySelectorAll("[data-created]")) {
    const text = `${label.dataset.provider} · ${relative(Number(label.dataset.created))}`;
    if (label.textContent !== text) label.textContent = text;
  }
}
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "class") node.className = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat())
    if (child !== null && child !== undefined)
      node.append(
        typeof child === "string" ? document.createTextNode(child) : child,
      );
  return node;
};
const button = (label, action, attrs = {}) =>
  el("button", { type: "button", onclick: action, ...attrs }, label);
const relative = (ms) => {
  const n = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  return n < 1
    ? "now"
    : n < 60
      ? `${n}m ago`
      : n < 1440
        ? `${Math.floor(n / 60)}h ago`
        : `${Math.floor(n / 1440)}d ago`;
};
async function api(path, options = {}) {
  const response = await fetch("/api/" + path, {
    ...options,
    signal: options.signal || AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json", ...options.headers },
  });
  const data = await response.json();
  if (response.status === 401 && path !== "login") {
    state.authenticated = false;
    state.loginMethod = data.loginMethod || state.loginMethod;
    login();
    throw Error("Sign in required");
  }
  if (!response.ok) throw Error(data.error || "Request failed");
  return data;
}
const post = (path, data) =>
  api(path, { method: "POST", body: JSON.stringify(data) });
function login() {
  source?.close();
  root.replaceChildren();
  if (state.loginMethod === "oidc") {
    root.append(
      el(
        "section",
        { class: "login" },
        el("div", { class: "mark" }, "◈"),
        el("h1", {}, state.name),
        el(
          "p",
          {},
          "Sign in with your owner account to access your agents and conversations.",
        ),
        button("Sign in", () => location.assign("/auth/login"), {
          class: "primary",
        }),
      ),
    );
    return;
  }
  const password = el("input", {
      type: "password",
      autocomplete: "current-password",
      placeholder: "Workspace password",
      required: "",
      "aria-label": "Workspace password",
    }),
    error = el("p", { class: "error" });
  const form = el(
    "form",
    {
      class: "login",
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          await post("login", { password: password.value });
          await sync();
          connect();
        } catch (e) {
          error.textContent = e.message;
        }
      },
    },
    el("div", { class: "mark" }, "◈"),
    el("h1", {}, "Your agents. Your workspace."),
    el("p", {}, "Sign in to connect the coding tools on your own machine."),
    password,
    el("button", { type: "submit", class: "primary" }, "Open workspace"),
    error,
  );
  root.append(form);
}
function setSelected(id) {
  const input = document.querySelector("#prompt");
  drafts.set(state.selected, input?.value || "");
  fileDrafts.set(state.selected, selectedFiles);
  selectedFiles = fileDrafts.get(id) || [];
  recoveryRequested = false;
  if (input) input.value = drafts.get(id) || "";
  const provider = document.querySelector("#provider"),
    task = state.tasks.find((t) => t.id === id);
  if (provider && task) provider.value = task.provider;
  if (!id) {
    const toggle = document.querySelector("#deploy-on-complete");
    if (toggle) toggle.checked = false;
  }
  state.selected = id;
  localStorage.setItem("workspace.chat", id);
  history.replaceState(null, "", id ? "?task=" + encodeURIComponent(id) : "/");
  state.detail = null;
  void sync();
  document.body.classList.remove("nav-open");
}
function select(label, items, value) {
  const node = el("select", { "aria-label": label });
  for (const [id, name] of items)
    node.append(el("option", { value: id }, name));
  node.value = value || items[0]?.[0] || "";
  return node;
}
function render() {
  if (!state.authenticated) return;
  lastRenderedView = viewSignature();
  const focused = document.activeElement,
    focusId = focused?.id,
    selection =
      focused?.selectionStart !== undefined
        ? [focused.selectionStart, focused.selectionEnd]
        : null;
  const oldMessages = document.querySelector(".messages"),
    scroll = oldMessages?.scrollTop || 0,
    atBottom =
      !oldMessages ||
      oldMessages.scrollHeight -
        oldMessages.scrollTop -
        oldMessages.clientHeight <
        80;
  const savedDraft = document.querySelector("#prompt")?.value || "";
  const existingDeploy = document.querySelector("#deploy-on-complete");
  const oldDeploy =
      existingDeploy?.dataset.chat === (state.selected || "")
        ? existingDeploy.checked
        : undefined,
    oldProject = document.querySelector("#project")?.value;
  const oldRunner = document.querySelector("#runner")?.value,
    oldProvider =
      document.querySelector("#provider")?.dataset.chat ===
      (state.selected || "")
        ? document.querySelector("#provider").value
        : undefined,
    oldMode =
      document.querySelector("#mode")?.dataset.chat === (state.selected || "")
        ? document.querySelector("#mode").value
        : undefined;
  root.replaceChildren();
  const task = state.tasks.find((t) => t.id === state.selected),
    detail = state.detail;
  const sidebar = el(
    "aside",
    { class: "sidebar" },
    el(
      "header",
      {},
      el("strong", {}, "◈ " + state.name),
      button("×", () => document.body.classList.remove("nav-open"), {
        class: "mobile-only",
        "aria-label": "Close sidebar",
      }),
    ),
    button("+ New conversation", () => setSelected(""), { class: "new" }),
    el("div", { class: "section-label" }, "CONVERSATIONS"),
  );
  const chatList = el("nav", {
    class: "conversation-list",
    "aria-label": "Conversations",
  });
  for (const { task: item, root: first, ids } of conversations(state.tasks)) {
    const title = conversationTitle(first, item);
    chatList.append(
      button(
        [
          el("span", { class: "chat-title" }, title),
          el(
            "small",
            { "data-created": item.created, "data-provider": item.provider },
            `${item.provider} · ${relative(item.created)}`,
          ),
        ],
        () => setSelected(item.id),
        {
          class: "chat " + (ids.has(state.selected) ? "selected" : ""),
          title,
        },
      ),
    );
  }
  const workspaceInfo = el("section", {
    class: "sidebar-workspace",
    "aria-label": "Workspace controls",
  });
  sidebar.append(chatList, workspaceInfo);
  sidebar.append(
    el(
      "footer",
      {},
      button("Settings", () => openSettings(api, post, state.runners, sync)),
      button("Connect a runner", pair),
      state.archiveUrl
        ? el(
            "a",
            {
              href: state.archiveUrl,
              target: "_blank",
              rel: "noopener noreferrer",
              class: "archive-link",
            },
            "Previous conversations",
          )
        : null,
      el(
        "p",
        {},
        `${state.runners.filter((r) => r.online).length} runners online`,
      ),
      themePicker(),
      el(
        "small",
        { class: "muted", "aria-label": "Web account" },
        "Web account: " + (state.accountLabel || state.owner || "Local owner"),
      ),
      button("Sign out", async () => {
        await post("logout", {});
        clearOutbox();
        drafts.clear();
        fileDrafts.clear();
        selectedFiles = [];
        state.authenticated = false;
        selectedFiles = [];
        login();
      }),
    ),
  );
  const selectedConversation = conversations(state.tasks).find(
    ({ task: item, ids }) => ids.has(state.selected),
  );
  const title = task
    ? conversationTitle(selectedConversation?.root || task, task)
    : "New conversation";
  const main = el(
    "main",
    {},
    el(
      "header",
      { class: "topbar" },
      button("☰", () => document.body.classList.toggle("nav-open"), {
        class: "mobile-only",
        "aria-label": "Open sidebar",
      }),
      el("strong", {}, title),
      el(
        "span",
        { class: "connection " + state.connection },
        state.connection === "live"
          ? "Connected"
          : state.connection === "offline"
            ? "Offline"
            : "Reconnecting…",
      ),
    ),
  );
  if (state.connection !== "live")
    main.append(
      el(
        "div",
        { class: "notice" },
        "Received tasks keep running on your runner. Reconnecting only refreshes their status.",
      ),
    );
  const uncertain = localStorage.getItem("workspace.pending");
  if (uncertain)
    main.append(
      el(
        "div",
        { class: "notice" },
        "Send acknowledgement missing. Check conversation history before starting another task. ",
        readOutbox(state.owner)
          ? recoveryControls(state.owner, post, async (id) => {
              setSelected(id);
              await sync();
            })
          : button("I checked history", () => {
              clearOutbox();
              render();
            }),
      ),
    );
  const messages = el("section", { class: "messages", "aria-live": "polite" });
  if (!task)
    messages.append(
      el(
        "div",
        { class: "welcome" },
        el("div", { class: "mark" }, "◈"),
        el("h1", {}, "What would you like to build?"),
        el(
          "p",
          {},
          "Choose a runner and a native agent. Keep working from any screen.",
        ),
        el(
          "div",
          { class: "cards" },
          ...[
            "Explore a codebase",
            "Implement a feature",
            "Review a change",
          ].map((text) =>
            button(text, () => {
              const input = document.querySelector("#prompt");
              input.value = text + " ";
              input.focus();
            }),
          ),
        ),
      ),
    );
  else {
    const chain = detail?.history || [{ task, events: detail?.events || [] }];
    for (const turn of chain) {
      const item = turn.task;
      messages.append(el("article", { class: "user-message" }, item.prompt));
      if (turn.eventsTruncated)
        messages.append(
          button("View earlier activity", () => {
            const dialog = el("dialog", { class: "panel-dialog" }),
              body = el("section", { class: "panel-body" }),
              close = button("Close", () => dialog.close());
            let before = turn.events[0]?.seq;
            const load = button("Load earlier", async () => {
              load.disabled = true;
              try {
                const data = await api(
                  "task-events?id=" +
                    encodeURIComponent(item.id) +
                    "&before=" +
                    before,
                );
                for (const row of [...data.events].reverse())
                  body.prepend(
                    el(
                      "pre",
                      { class: "file-preview" },
                      JSON.stringify(row.event, null, 2),
                    ),
                  );
                before = data.before;
                load.disabled = !before;
              } catch (error) {
                body.append(el("p", { class: "error" }, error.message));
              }
            });
            dialog.append(
              el(
                "header",
                {},
                el("strong", {}, "Durable earlier activity"),
                close,
              ),
              load,
              body,
            );
            dialog.addEventListener("close", () => dialog.remove());
            document.body.append(dialog);
            dialog.showModal();
            load.click();
          }),
        );

      if (item.files?.length)
        messages.append(
          el("div", { class: "files-row" }, ...item.files.map(fileCard)),
        );
      let answer = "",
        activities = [];
      for (const row of turn.events) {
        const e = row.event;
        if (e.type === "delta") answer += e.text || "";
        if (e.type === "message")
          answer = e.replace
            ? e.text
            : answer + (answer ? "\n\n" : "") + e.text;
        if (e.type === "activity") activities.push(e.text);
        if (e.type === "error") activities.push("Error: " + e.text);
        if (e.type === "handoff" && e.from !== e.to)
          messages.append(
            el(
              "p",
              { class: "task-status" },
              `${e.from} → ${e.to} · shared task context · ${e.resumed ? "resumed native session" : "new native session"}`,
            ),
          );
      }
      if (item.deployment)
        messages.append(
          el(
            "details",
            {},
            el("summary", {}, "Deploy · " + item.deployment.status),
            el(
              "pre",
              { class: "file-preview" },
              JSON.stringify(item.deployment, null, 2),
            ),
          ),
        );
      for (const row of turn.events)
        if (row.event.type === "artifact")
          messages.append(fileCard(row.event.file));
      if (activities.length)
        messages.append(
          el(
            "details",
            {},
            el("summary", {}, `${activities.length} activity updates`),
            ...activities.map((t) => el("p", {}, t)),
          ),
        );
      if (answer)
        messages.append(
          el(
            "article",
            { class: "agent-message" },
            el("small", {}, item.provider),
            el("div", { class: "answer" }, answer),
            button("Copy", () => navigator.clipboard.writeText(answer), {
              class: "copy",
            }),
          ),
        );
      messages.append(
        el(
          "p",
          { class: "task-status" },
          ["queued", "running", "waiting-approval"].includes(item.status)
            ? "◌ Running on your machine. You can close this page."
            : item.status === "uncertain"
              ? "Worker interrupted. Inspect the checkpoint before continuing; no action was replayed."
              : item.status,
        ),
      );
    }
  }
  for (const a of detail?.approvals || [])
    messages.append(approvalCard(a, post, sync));
  if (detail?.checkpoint)
    messages.append(
      el(
        "details",
        {},
        el("summary", {}, "Durable checkpoint"),
        el("pre", {}, JSON.stringify(detail.checkpoint, null, 2)),
      ),
    );
  if (task?.status === "uncertain")
    messages.append(
      button("Continue from checkpoint", () => {
        recoveryRequested = true;
        const field = document.querySelector("#prompt");
        field.value =
          "Reconcile the interrupted run using the checkpoint, Git state and native receipts before continuing. Do not repeat unverified external writes.";
        field.focus();
        const send = document.querySelector(".send");
        if (send) send.disabled = false;
      }),
    );
  main.append(messages);
  const runner = select(
    "Runner",
    state.runners.filter((r) => r.online).map((r) => [r.id, r.name]),
    task?.runner || oldRunner,
  );
  runner.id = "runner";
  const provider = select("Agent", [], null);
  provider.id = "provider";
  provider.dataset.chat = state.selected || "";
  function fillProviders() {
    provider.replaceChildren();
    const selectedRunner = state.runners.find((r) => r.id === runner.value);
    const priority = selectedRunner?.routing?.order || [];
    for (const p of [...(selectedRunner?.providers || [])].sort(
      (a, b) => priority.indexOf(a.id) - priority.indexOf(b.id),
    ))
      provider.append(el("option", { value: p.id }, p.name));
    provider.value =
      oldProvider || task?.provider || provider.options[0]?.value || "";
    if (!provider.value && provider.options.length) provider.selectedIndex = 0;
  }
  fillProviders();
  runner.addEventListener("change", fillProviders);
  const project = select(
    "Repository",
    task && !task.project
      ? [["", "Legacy workspace"]]
      : (state.runners.find((r) => r.id === runner.value)?.projects || []).map(
          (p) => [p.id, p.name],
        ),
    task?.project || oldProject,
  );
  project.id = "project";
  if (task) project.disabled = true;
  runner.addEventListener("change", () => {
    if (task) return;
    project.replaceChildren(
      ...(state.runners.find((r) => r.id === runner.value)?.projects || []).map(
        (p) => el("option", { value: p.id }, p.name),
      ),
    );
  });
  const deploy = el("input", {
    type: "checkbox",
    id: "deploy-on-complete",
    "aria-label": "Deploy khi hoàn tất",
    "data-chat": state.selected || "",
  });
  deploy.checked = oldDeploy ?? task?.deploy ?? false;
  const mode = select(
    "Permissions",
    [
      ["read-only", "Read / plan"],
      ["workspace-write", "Edit workspace"],
      ["full-access", "Full access"],
    ],
    oldMode ?? task?.mode ?? "full-access",
  );
  mode.id = "mode";
  mode.dataset.chat = state.selected || "";
  const updateDeploy = () => {
    const profile = state.runners
      .find((r) => r.id === runner.value)
      ?.projects?.find((p) => p.id === project.value);
    deploy.disabled = mode.value === "read-only" || !profile?.deploy;
    deploy.title = deploy.disabled
      ? "Choose an editable repository with deployment configured"
      : "Run tests, push, follow release gates and verify production";
    if (deploy.disabled) deploy.checked = false;
  };
  mode.addEventListener("change", updateDeploy);
  project.addEventListener("change", updateDeploy);
  runner.addEventListener("change", updateDeploy);
  updateDeploy();
  if (task) {
    runner.disabled = true;
    provider.disabled = ![
      "completed",
      "failed",
      "cancelled",
      "uncertain",
    ].includes(task.status);
    mode.disabled = !["completed", "failed", "cancelled", "uncertain"].includes(
      task.status,
    );
  }
  const metering = el("div");
  const updateMetering = () =>
    metering.replaceChildren(
      profileWidget(post, {
        runner: state.runners.find((r) => r.id === runner.value),
        provider: provider.value,
      }),
      usageWidget(post, {
        runner: runner.value,
        provider: provider.value,
        taskId: task?.id,
        context: (detail?.history || [])
          .flatMap((h) => h.events || [])
          .concat(detail?.events || [])
          .map((r) => r.event)
          .filter(
            (e) =>
              e.type === "provider-usage" &&
              e.provider === provider.value &&
              e.context,
          )
          .map((e) => e.context)
          .sort((a, b) => b.observedAt - a.observedAt)[0],
      }),
    );
  provider.addEventListener("change", updateMetering);
  runner.addEventListener("change", updateMetering);
  updateMetering();
  const prompt = el("textarea", {
    id: "prompt",
    placeholder: "Describe a task…",
    rows: "1",
    "aria-label": "Message",
  });
  prompt.value = savedDraft;
  prompt.addEventListener("input", () => resizePrompt(prompt));
  requestAnimationFrame(() => {
    if (prompt.isConnected) resizePrompt(prompt);
  });
  const error = el("p", { class: "error" });
  const submit = el(
    "button",
    { type: "submit", class: "primary send", "aria-label": "Send task" },
    composerIcon("send"),
  );
  submit.disabled =
    state.busy ||
    Boolean(uncertain) ||
    state.connection !== "live" ||
    !runner.value ||
    Boolean(
      task && !["completed", "failed", "cancelled"].includes(task.status),
    );
  const sendBlocked = submit.disabled;
  const updateSubmit = () => {
    submit.disabled = sendBlocked || !prompt.value.trim();
  };
  prompt.addEventListener("input", updateSubmit);
  prompt.addEventListener("keydown", (event) => {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.isComposing &&
      matchMedia("(pointer:fine)").matches &&
      !submit.disabled
    ) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  updateSubmit();
  const permissionButton = button(
    "",
    () => {
      if (matchMedia("(max-width: 700px)").matches)
        document.body.classList.add("nav-open");
      mode.focus();
    },
    { class: "composer-icon permission-button" },
  );
  permissionButton.append(composerIcon("shield"));
  const updatePermissionButton = () => {
    const label = "Permissions: " + mode.selectedOptions[0].textContent;
    permissionButton.title = label;
    permissionButton.setAttribute("aria-label", label);
    permissionButton.dataset.mode = mode.value;
  };
  mode.addEventListener("change", updatePermissionButton);
  updatePermissionButton();
  const attach = button(
    "",
    () => document.querySelector("#file-upload").click(),
    {
      class: "composer-icon attach-button",
      title: "Attach files",
      "aria-label": "Attach files",
    },
  );
  attach.append(composerIcon("plus"));
  const running =
    task && ["queued", "running", "waiting-approval"].includes(task.status);
  const stop = running
    ? button("", () => post("stop", { id: task.id }), {
        class: "composer-icon stop-button",
        title: "Stop task",
        "aria-label": "Stop task",
      })
    : null;
  stop?.append(composerIcon("stop"));
  if (running) submit.hidden = true;
  const form = el(
    "form",
    {
      class: "composer",
      onsubmit: async (e) => {
        e.preventDefault();
        if (state.busy || !prompt.value.trim() || submit.disabled) return;
        state.busy = true;
        submit.disabled = true;
        const id = crypto.randomUUID(),
          text = prompt.value;
        try {
          const request = {
            id,
            prompt: text,
            runner: runner.value,
            provider: provider.value,
            mode: mode.value,
            previous: task?.id,
            project: project.value || undefined,
            deploy: deploy.checked,
            recover: recoveryRequested,
            files: selectedFiles.map((f) => f.id),
          };
          saveOutbox(state.owner, request);
          await post("tasks", request);
          clearOutbox();
          prompt.value = "";
          selectedFiles = [];
          state.busy = false;
          setSelected(id);
        } catch (e) {
          state.busy = false;
          error.textContent =
            e.message + " Check conversation history before sending again.";
          await sync();
        }
      },
    },
    prompt,
    el(
      "div",
      { class: "files-row" },
      ...selectedFiles.map((f) =>
        el(
          "div",
          {},
          fileCard(f),
          button("Remove", () => {
            selectedFiles = selectedFiles.filter((x) => x.id !== f.id);
            render();
          }),
        ),
      ),
    ),
    el(
      "div",
      { class: "composer-tools" },
      attach,
      permissionButton,
      el(
        "label",
        { class: "deploy-toggle", title: "Deploy khi hoàn tất" },
        deploy,
        "Deploy",
      ),
      el("span", { class: "composer-spacer" }),
      dictationButton(prompt, error),
      stop,
      submit,
    ),
    error,
  );
  const agentDetails = el(
    "details",
    { class: "agent-details" },
    el("summary", {}, "Account, quota & tools"),
    metering,
    el(
      "small",
      { class: "muted" },
      "Native login stays on the runner. Deployment follows repository release gates.",
    ),
  );
  agentDetails.open = agentDetailsOpen;
  agentDetails.addEventListener("toggle", () => {
    agentDetailsOpen = agentDetails.open;
  });
  workspaceInfo.append(
    el("div", { class: "section-label" }, "WORKSPACE"),
    el(
      "div",
      { class: "workspace-selectors" },
      ...[
        ["Runner", runner],
        ["Repository", project],
        ["Agent", provider],
        ["Permissions", mode],
      ].map(([label, control]) =>
        el("label", {}, el("span", {}, label), control),
      ),
    ),
    el(
      "div",
      { class: "workspace-actions" },
      button("Workspace", () => openWorkspace(post, runner.value)),
      state.runners.find((r) => r.id === runner.value)?.browser
        ? button("Browser", () => openBrowser(post, runner.value))
        : null,
    ),
    agentDetails,
  );
  const upload = el("input", {
    type: "file",
    id: "file-upload",
    multiple: "",
    "aria-label": "Attach files",
    hidden: "",
  });
  upload.addEventListener("change", async () => {
    try {
      for (const file of [...upload.files].slice(
        0,
        10 - selectedFiles.length,
      )) {
        const id = crypto.randomUUID();
        const response = await fetch(
          "/api/files?id=" + id + "&name=" + encodeURIComponent(file.name),
          { method: "POST", body: file, signal: AbortSignal.timeout(900000) },
        );
        const data = await response.json();
        if (!response.ok)
          throw Error(data.error || "Upload was not acknowledged");
        selectedFiles.push(data);
      }
      render();
    } catch (e) {
      error.textContent = e.message;
    }
  });
  form.append(upload);
  prompt.addEventListener("keydown", (e) => {
    if (
      e.key === "Enter" &&
      !e.isComposing &&
      !e.shiftKey &&
      (!matchMedia("(max-width:700px)").matches || e.ctrlKey || e.metaKey)
    ) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  main.append(form);
  root.append(sidebar, main);
  messages.scrollTop = atBottom ? messages.scrollHeight : scroll;
  const restored = focusId && document.getElementById(focusId);
  if (restored) {
    restored.focus({ preventScroll: true });
    if (selection && restored.setSelectionRange)
      restored.setSelectionRange(...selection);
  }
}
function themePicker() {
  const picker = select(
    "Appearance",
    [
      ["neutral", "Neutral"],
      ["codex", "Codex accent"],
      ["claude", "Claude accent"],
      ["antigravity", "Antigravity accent"],
    ],
    localStorage.getItem("workspace.theme") || "neutral",
  );
  document.documentElement.dataset.theme = picker.value;
  picker.addEventListener("change", () => {
    document.documentElement.dataset.theme = picker.value;
    localStorage.setItem("workspace.theme", picker.value);
  });
  return picker;
}
function pair() {
  const dialog = el("dialog"),
    code = el("input", {
      "aria-label": "Pairing code",
      placeholder: "Code from runner terminal",
      autocomplete: "off",
    }),
    error = el("p", { class: "error" });
  dialog.append(
    el("h2", {}, "Connect your machine"),
    el(
      "p",
      {},
      "Run the runner on the machine where your CLIs are logged in. Paste its one-use pairing code below.",
    ),
    el(
      "pre",
      {},
      `npm run runner -- --hub ${location.origin} --workspace /path/to/project`,
    ),
    code,
    error,
    button(
      "Connect",
      async () => {
        try {
          await post("pair", { code: code.value });
          dialog.close();
          dialog.remove();
          await sync();
        } catch (e) {
          error.textContent = e.message;
        }
      },
      { class: "primary" },
    ),
    button("Cancel", () => {
      dialog.close();
      dialog.remove();
    }),
  );
  document.body.append(dialog);
  dialog.showModal();
}
async function sync() {
  if (syncing) {
    pending = true;
    return;
  }
  syncing = true;
  try {
    do {
      pending = false;
      const data = await api("state");
      const lastOwner = localStorage.getItem("workspace.owner");
      if (lastOwner && data.owner && lastOwner !== data.owner) {
        clearOutbox();
        drafts.clear();
        fileDrafts.clear();
        selectedFiles = [];
        state.selected = "";
        state.detail = null;
        localStorage.removeItem("workspace.chat");
      }
      if (data.owner) localStorage.setItem("workspace.owner", data.owner);
      Object.assign(state, data, { authenticated: true });
      const selected = state.selected;
      if (selected) {
        const detail = await api("task?id=" + encodeURIComponent(selected));
        if (state.selected === selected) {
          if (detail.head && detail.head !== selected) {
            state.selected = detail.head;
            state.detail = null;
            pending = true;
            localStorage.setItem("workspace.chat", detail.head);
            history.replaceState(
              null,
              "",
              "?task=" + encodeURIComponent(detail.head),
            );
            continue;
          }
          state.detail = detail;
          if (detail.task && !state.tasks.some((t) => t.id === detail.task.id))
            state.tasks.push(detail.task);
        } else pending = true;
      }
      const id = localStorage.getItem("workspace.pending");
      if (id) {
        let received = state.tasks.find((t) => t.id === id);
        if (!received) {
          try {
            received = (await api("task?id=" + encodeURIComponent(id))).task;
          } catch {}
        }
        if (received) {
          clearOutbox();
          if (!state.selected) {
            state.tasks.push(received);
            setSelected(id);
          }
        }
      }
      if (lastRenderedView !== viewSignature()) render();
      else refreshRelativeTimes();
    } while (pending);
  } catch {
  } finally {
    syncing = false;
  }
}
function scheduleSync() {
  if (!refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void sync();
    }, 200);
}
function connect() {
  clearTimeout(retry);
  source?.close();
  if (!state.authenticated) return;
  if (!navigator.onLine) {
    state.connection = "offline";
    render();
    return;
  }
  state.connection = "connecting";
  const current = new EventSource("/api/events");
  source = current;
  current.onopen = () => {
    if (source !== current) return;
    state.connection = "live";
    void sync();
  };
  current.onmessage = scheduleSync;
  current.onerror = () => {
    if (source !== current) return;
    current.close();
    state.connection = navigator.onLine ? "reconnecting" : "offline";
    render();
    retry = setTimeout(connect, 2000);
  };
}
for (const name of ["online", "offline", "pageshow"])
  addEventListener(name, () => {
    void sync();
    connect();
  });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    source?.close();
    clearTimeout(retry);
  } else {
    void sync();
    connect();
  }
});
state.selected =
  new URLSearchParams(location.search).get("task") || state.selected;
async function initialize() {
  try {
    const config = await api("session");
    Object.assign(state, {
      authenticated: config.authenticated,
      loginMethod: config.loginMethod,
      name: config.name,
      archiveUrl: config.archiveUrl,
    });
    document.title = state.name;
    if (!config.authenticated) {
      login();
      return;
    }
    await sync();
    connect();
  } catch {
    state.connection = "reconnecting";
    retry = setTimeout(initialize, 3000);
  }
}
void initialize();
setInterval(() => {
  if (!document.hidden) void sync();
}, 30000);
