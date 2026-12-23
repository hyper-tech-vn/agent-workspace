import {
  updateTranscript,
  disposeTranscript,
  refreshElapsedTimes,
} from "./chat-stream.js";
import { composerIcon, resizePrompt, dictationButton } from "./composer.js";
import { conversations, conversationTitle } from "./conversations.js";
import { openProviderPicker } from "./provider-picker.js";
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
  pendingSend: null,
  sendError: "",
  refreshError: "",
  connection: "connecting",
  busy: false,
  importingProviders: [],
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
let syncRetryTimer,
  syncFailures = 0,
  nextSyncAt = 0;
let agentDetailsOpen = false;
const drafts = new Map();
const permissionDrafts = new Map();
const fileDrafts = new Map();
let selectedFiles = [],
  recoveryRequested = false;
let lastRenderedView = null,
  lastLayout = null,
  refreshMetering = null,
  lastUsage = null;
const detailCache = new Map();
const pendingForView = () => {
  const p = state.pendingSend;
  return p &&
    (state.selected === p.id ||
      state.selected === p.origin ||
      state.detail?.history?.some((turn) => turn.task.id === p.previous))
    ? p
    : null;
};
const layoutSignature = () =>
  JSON.stringify({
    ...state,
    detail: state.detail
      ? {
          ...state.detail,
          events: undefined,
          history: state.detail.history?.map((turn) => ({
            ...turn,
            events: undefined,
          })),
        }
      : null,
  });
const transcriptHelpers = () => ({ el, button, fileCard, earlierActivity });
function updateView() {
  if (lastRenderedView === viewSignature()) {
    refreshRelativeTimes();
    return;
  }
  const messages = document.querySelector(".messages");
  if (lastLayout === layoutSignature() && messages && state.selected) {
    updateTranscript(
      messages,
      {
        task: state.tasks.find((t) => t.id === state.selected),
        detail: state.detail,
        pendingSend: pendingForView(),
        connection: state.connection,
      },
      transcriptHelpers(),
    );
    const usage = (state.detail?.events || [])
      .filter((r) => r.event.type === "provider-usage")
      .at(-1)?.seq;
    if (usage !== lastUsage) {
      refreshMetering?.();
      lastUsage = usage;
    }
    lastRenderedView = viewSignature();
    refreshRelativeTimes();
  } else render();
}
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
  disposeTranscript(document.querySelector(".messages"));
  detailCache.clear();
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
  if (state.detail)
    detailCache.set(state.detail.task?.id || state.selected, state.detail);
  while (detailCache.size > 6)
    detailCache.delete(detailCache.keys().next().value);
  state.detail = detailCache.get(id) || null;
  render();
  void sync();
  closeMobileSidebar();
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
  lastLayout = layoutSignature();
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
  const reopenWorkspace = document.querySelector("#workspace-dialog")?.open;
  const reopenPreferences = document.querySelector("#preferences-dialog")?.open;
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
      button("‹", () => setSidebarOpen(false), {
        class: "sidebar-close",
        "aria-label": "Close sidebar",
      }),
    ),
    button("+ New conversation", () => setSelected(""), { class: "new" }),
    el("div", { id: "provider-switch-slot" }),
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
  const workspaceInfo = el("dialog", {
    id: "workspace-dialog",
    class: "panel-dialog workspace-settings-dialog brain-dialog",
    "aria-label": "Workspace settings",
  });
  const preferences = el("dialog", {
    id: "preferences-dialog",
    class: "panel-dialog workspace-settings-dialog brain-dialog",
    "aria-label": "Account and settings",
  });
  const workspaceBody = el("div", { class: "workspace-sheet-body" });
  const preferencesBody = el("div", { class: "workspace-sheet-body" });
  function showSheet(dialog) {
    closeMobileSidebar();
    if (!dialog.open) dialog.showModal();
  }
  for (const [dialog, title, description, body] of [
    [workspaceInfo, "Task settings", "Permissions and workspace", workspaceBody],
    [
      preferences,
      "Account & settings",
      "Provider account and app preferences",
      preferencesBody,
    ],
  ]) {
    dialog.append(
      el(
        "header",
        { class: "workspace-sheet-header" },
        el("div", {}, el("h2", {}, title), el("p", {}, description)),
        button("Close", () => dialog.close(), {
          "aria-label": "Close " + title,
          class: "sheet-close",
        }),
      ),
      body,
    );
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog) return;
      const bounds = dialog.getBoundingClientRect();
      if (
        event.clientX < bounds.left ||
        event.clientX > bounds.right ||
        event.clientY < bounds.top ||
        event.clientY > bounds.bottom
      )
        dialog.close();
    });
    dialog.addEventListener("close", () =>
      document
        .querySelector("main .sidebar-toggle")
        ?.focus({ preventScroll: true }),
    );
  }
  const workspaceName = el(
    "strong",
    {},
    task?.project || oldProject || "Choose workspace",
  );
  const workspaceMeta = el("small", {}, "Runner · Permissions");
  const workspaceCard = button(
    [
      el("span", { class: "workspace-card-icon", "aria-hidden": "true" }, "▣"),
      el(
        "span",
        { class: "workspace-card-copy" },
        workspaceName,
        workspaceMeta,
      ),
      el(
        "span",
        { class: "workspace-card-chevron", "aria-hidden": "true" },
        "›",
      ),
    ],
    () => {
      closeMobileSidebar();
      openWorkspace(post, runner.value, { project: project.value, branch: task?.workspace?.branch, browser: state.runners.find(r=>r.id===runner.value)?.browser === true });
    },
    { class: "workspace-card", "aria-label": "Open workspace" },
  );
  const dock = el(
    "div",
    { class: "sidebar-dock" },
    workspaceCard,
    button(
      [
        el("span", { "aria-hidden": "true" }, "⚙︎"),
        el("span", {}, "Account & settings"),
      ],
      () => showSheet(preferences),
      { class: "sidebar-settings-link" },
    ),
  );
  sidebar.append(chatList, dock);
  const sidebarPreferences = el(
    "div",
    { class: "sidebar-preferences" },
    el("h3", {}, "App preferences"),
    el(
      "div",
      { class: "appearance-field" },
      el("span", {}, "Appearance"),
      appearanceNote(),
    ),
    button("Providers & models", () => {
      preferences.close();
      openSettings(api, post, state.runners, sync);
    }),
    el("details", { class: "advanced-settings" }, el("summary", {}, "Advanced"),
      button("Manage machines", () => { preferences.close(); pair(); })),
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
      "small",
      { class: "muted" },
      `${state.runners.filter((r) => r.online).length} runners online`,
    ),
  );
  const account = state.accountLabel || state.owner || "Local owner";
  sidebar.append(
    el(
      "footer",
      { class: "sidebar-account" },
      el(
        "span",
        { class: "account-avatar", "aria-hidden": "true" },
        account.slice(0, 1).toUpperCase(),
      ),
      el(
        "div",
        {
          class: "account-identity",
          "aria-label": "Web account",
          title: account,
        },
        el("strong", {}, account.split("@")[0]),
        el("small", {}, "Signed in"),
      ),
      button(
        "↪︎",
        async () => {
          await post("logout", {});
          clearOutbox();
          drafts.clear();
          permissionDrafts.clear();
          fileDrafts.clear();
          selectedFiles = [];
          state.authenticated = false;
          login();
        },
        {
          class: "account-signout",
          "aria-label": "Sign out",
          title: "Sign out",
        },
      ),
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
      button("☰", () => setSidebarOpen(!sidebarOpen()), {
        class: "sidebar-toggle",
        "data-sidebar-toggle": "",
        "aria-label": "Toggle sidebar",
      }),
      el("strong", {}, title),
      button("", () => chooseProvider(), {
        class: "provider-badge",
        "aria-label": "Choose provider for this conversation",
        "aria-haspopup": "dialog",
      }),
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
  if (state.refreshError && state.connection === "live")
    main.append(
      el(
        "div",
        { class: "notice refresh-notice", role: "status" },
        state.refreshError,
        button("Retry", () => {
          nextSyncAt = 0;
          void sync();
        }),
      ),
    );
  const uncertain = !state.busy && localStorage.getItem("workspace.pending");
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
  const reuseMessages = oldMessages?.dataset.chat === state.selected;
  if (oldMessages && !reuseMessages) disposeTranscript(oldMessages);
  const messages = reuseMessages
    ? oldMessages
    : el("section", {
        class: "messages",
        "aria-label": "Conversation",
        "data-chat": state.selected,
      });
  messages.querySelector(".transcript-extra")?.remove();
  if (!task && !pendingForView()) {
    disposeTranscript(messages);
    messages.replaceChildren();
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
  } else {
    messages.querySelector(".welcome")?.remove();
    updateTranscript(
      messages,
      {
        task,
        detail,
        pendingSend: pendingForView(),
        connection: state.connection,
      },
      transcriptHelpers(),
    );
  }
  const messageTail = el("div", { class: "transcript-extra" });
  for (const a of detail?.approvals || [])
    messageTail.append(approvalCard(a, post, sync));
  if (task?.status === "uncertain")
    messageTail.append(
      button("Continue from checkpoint", () => {
        recoveryRequested = true;
        const field = document.querySelector("#prompt");
        if (!field.value.trim())
          field.value =
            "Reconcile the interrupted run using the checkpoint, Git state and native receipts before continuing. Do not repeat unverified external writes.";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.focus();
      }),
    );
  messages.append(messageTail);
  main.append(messages);
  const runner = select(
    "Runner",
    state.runners.filter((r) => r.online).map((r) => [r.id, r.name]),
    task?.runner || oldRunner,
  );
  runner.id = "runner";
  let providerButton;
  const provider = select("Agent", [], null);
  provider.id = "provider";
  provider.dataset.chat = state.selected || "";
  function updateProviderBadge() {
    const badge = main.querySelector(".provider-badge");
    const name = provider.selectedOptions[0]?.textContent || "Agent";
    badge.textContent =
      name;
    badge.title =
      task ? "Provider for this conversation: " + name : "Provider for the new conversation: " + name;
    if (providerButton) {
      providerButton.textContent = name + " ⌄";
      providerButton.dataset.provider = provider.value;
    }
  }
  function fillProviders() {
    provider.replaceChildren();
    const selectedRunner = state.runners.find((r) => r.id === runner.value);
    const priority = selectedRunner?.routing?.order || [];
    for (const p of [...(selectedRunner?.providers || [])].sort(
      (a, b) => priority.indexOf(a.id) - priority.indexOf(b.id),
    ))
      provider.append(el("option", { value: p.id }, p.name));
    provider.value =
      pendingForView()?.provider ||
      oldProvider ||
      task?.provider ||
      provider.options[0]?.value ||
      "";
    if (!provider.value && provider.options.length) provider.selectedIndex = 0;
    applyProviderTheme(main, provider.value);
    updateProviderBadge();
  }
  fillProviders();
  provider.addEventListener("change", () => {
    applyProviderTheme(main, provider.value);
    updateProviderBadge();
  });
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
  const fixedDeployIntent =
    task && ["queued", "running", "waiting-approval"].includes(task.status);
  deploy.checked = fixedDeployIntent
    ? (task.autoDeploy ?? task.deploy) === true
    : (oldDeploy ?? task?.deploy ?? pendingForView()?.deploy ?? false);
  const mode = select(
    "Permissions",
    [
      ["read-only", "Read / plan"],
      ["workspace-write", "Edit workspace"],
      ["full-access", "Full access"],
    ],
    oldMode ?? permissionDrafts.get(state.selected) ?? task?.mode ?? "full-access",
  );
  mode.id = "mode";
  mode.dataset.chat = state.selected || "";
  mode.addEventListener("change", () => {
    if (state.selected) permissionDrafts.set(state.selected, mode.value);
  });
  const updateDeploy = () => {
    const profile = state.runners
      .find((r) => r.id === runner.value)
      ?.projects?.find((p) => p.id === project.value);
    deploy.disabled =
      fixedDeployIntent || mode.value === "read-only" || !profile?.deploy;
    deploy.title = fixedDeployIntent
      ? "This run keeps its saved deployment intent. Configure the next turn after it finishes."
      : deploy.disabled
        ? "Choose an editable repository with deployment configured"
        : "Run tests, push, follow release gates and verify production";
    if (deploy.disabled && !fixedDeployIntent) deploy.checked = false;
  };
  mode.addEventListener("change", updateDeploy);
  project.addEventListener("change", updateDeploy);
  runner.addEventListener("change", updateDeploy);
  updateDeploy();
  provider.disabled = state.busy;
  mode.disabled = state.busy;
  if (task) {
    runner.disabled = true;
    provider.disabled =
      state.busy || state.importingProviders.includes(task?.id) ||
      !["completed", "failed", "cancelled", "uncertain"].includes(task.status);
  }
  function adoptContinuation(id, selectedMode) {
    const draft = document.querySelector("#prompt")?.value || "";
    drafts.set(id, draft);
    fileDrafts.set(id, selectedFiles);
    const nextMode = selectedMode || permissionDrafts.get(state.selected);
    if (nextMode) permissionDrafts.set(id, nextMode);
    setSelected(id);
  }
  function chooseProvider() {
    if (provider.disabled) return;
    const target = state.runners.find(r => r.id === runner.value);
    closeMobileSidebar();
    openProviderPicker({
      providers: (target?.providers || []).filter((item) =>
        !task || item.contextImport || item.id === provider.value),
      current: provider.value,
      importing: Boolean(task),
      retryCurrent: Boolean(task?.contextImport && task.status !== "completed"),
      inventory: target?.inventory,
      onSelect: async (id) => {
        if (!task) {
          provider.value = id;
          provider.dispatchEvent(new Event("change", { bubbles: true }));
          document.querySelector("#prompt")?.focus();
          return;
        }
        if (state.selected !== task.id || state.importingProviders.includes(task.id) || state.busy)
          return;
        state.importingProviders.push(task.id);
        state.sendError = "";
        render();
        try {
          const accepted = await post("tasks", {
            id: crypto.randomUUID(),
            previous: task.id,
            provider: id,
            contextImport: true,
          });
          if (!state.tasks.some((item) => item.id === accepted.id))
            state.tasks.push(accepted);
          if (state.selected === task.id) adoptContinuation(accepted.id);
        } catch (error) {
          if (state.selected === task.id) state.sendError = error.message;
        } finally {
          state.importingProviders = state.importingProviders.filter((id) => id !== task.id);
          render();
          await sync();
        }
      },
    });
  }
  provider.hidden = true;
  provider.style.display = "none";
  providerButton = button("", chooseProvider, { class: "provider-switch-compact", "aria-label": "Change provider", "aria-haspopup": "dialog" });
  providerButton.disabled = provider.disabled;
  main.querySelector(".provider-badge").disabled = provider.disabled;
  providerButton.title = provider.disabled ? "Wait for the current task to stop" : "Choose who continues this conversation";
  updateProviderBadge();
  sidebar.querySelector("#provider-switch-slot").append(provider, providerButton);
  if (task && ["failed", "uncertain"].includes(task.status))
    messageTail.append(button("Choose provider to continue", chooseProvider, { class: "continue-provider" }));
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
  refreshMetering = updateMetering;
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
  error.textContent = state.sendError;
  const nativeQueue = !task?.contextImport && task?.nativeQueue &&
    ["running", "waiting-approval"].includes(task.status);
  const nativeName = task?.provider === "claude" ? "Claude" : "Codex";
  const sendLabel = nativeQueue ? "Queue in " + nativeName : "Send task";
  const submit = el(
    "button",
    { type: "submit", class: "primary send", "aria-label": sendLabel, title: sendLabel },
    composerIcon("send"),
  );
  if (state.busy) {
    submit.replaceChildren(
      el("span", { class: "send-spinner", "aria-hidden": "true" }),
    );
    submit.setAttribute("aria-label", "Sending task");
  }
  submit.disabled =
    state.busy ||
    state.importingProviders.includes(task?.id) ||
    Boolean(uncertain) ||
    state.connection !== "live" ||
    !runner.value ||
    Boolean(
      task && !nativeQueue &&
      !["completed", "failed", "cancelled", "uncertain"].includes(task.status),
    );
  const sendBlocked = submit.disabled;
  const updateSubmit = () => {
    const newPermissions = fixedDeployIntent && mode.value !== task.mode;
    submit.disabled = sendBlocked || newPermissions || !prompt.value.trim();
    const label = newPermissions
      ? "Send with selected permissions after the current turn ends"
      : sendLabel;
    submit.title = label;
    submit.setAttribute("aria-label", state.busy ? "Sending task" : label);
  };
  mode.addEventListener("change", updateSubmit);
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
      showSheet(workspaceInfo);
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
  if (running && !nativeQueue) submit.hidden = true;
  const queueItems = nativeQueue ? task.nativeQueueItems || [] : [];
  const changeQueue = async (item, action, values = {}) => {
    const receipt = await post("native-follow-up", {
      id: task.id,
      requestId: crypto.randomUUID(),
      queuedSubmissionId: item.id,
      action,
      ...values,
    });
    await sync();
    return receipt;
  };
  const queueList = queueItems.length
    ? el(
        "section",
        { class: "composer-queue", "aria-label": "Queued messages" },
        el("strong", {}, "Queued messages"),
        el("ol", {}, ...queueItems.map((item, index) => {
          const actions = el("div", { class: "composer-queue-actions" });
          const itemError = el("p", { class: "error", role: "status" });
          const sendAction = async (action, values = {}) => {
            const controls = [...actions.querySelectorAll("button:not([disabled])")];
            for (const control of controls) control.disabled = true;
            itemError.textContent = "";
            try {
              const receipt = await changeQueue(item, action, values);
              if (receipt.steered === false) {
                itemError.textContent = "Codex returned the message to the queue.";
                return false;
              }
              return true;
            } catch (error) {
              itemError.textContent = error.message;
              return false;
            } finally {
              for (const control of controls) control.disabled = false;
            }
          };
          if (task.provider === "codex") {
            if (item.editable && task.nativeQueueSteer)
              actions.append(button("Steer", () => sendAction("steer"), {
                title: "Send this message to the active Codex turn",
              }));
            if (item.editable) actions.append(button("Edit", () => {
              const editor = el("textarea", { "aria-label": "Edit queued message", rows: "4" });
              editor.value = item.prompt;
              const sheet = el("dialog", { class: "panel-dialog" },
                el("strong", {}, "Edit queued message"), editor,
              );
              const editError = el("p", { class: "error", role: "status" });
              const save = button("Save", async () => {
                save.disabled = true;
                if (editor.value.trim() && await sendAction("edit", { prompt: editor.value })) sheet.close();
                else editError.textContent = itemError.textContent || "Enter a message before saving";
                save.disabled = false;
              });
              sheet.append(el("div", { class: "panel-toolbar" }, save, button("Cancel", () => sheet.close())), editError);
              sheet.addEventListener("close", () => sheet.remove(), { once: true });
              document.body.append(sheet);
              sheet.showModal();
            }));
            if (task.nativeQueueComplete && index > 0)
              actions.append(button("Move up", () => sendAction("move", { offset: -1 })));
            if (task.nativeQueueComplete && index < queueItems.length - 1)
              actions.append(button("Move down", () => sendAction("move", { offset: 1 })));
            actions.append(button("Remove", () => sendAction("remove")));
          }
          return el("li", {}, el("details", {},
            el("summary", {}, item.prompt.split("\n")[0].slice(0, 120)),
            el("p", {}, item.prompt),
          ), actions, itemError);
        })),
      )
    : null;

  const form = el(
    "form",
    {
      class: "composer",
      onsubmit: async (e) => {
        e.preventDefault();
        if (state.busy || !prompt.value.trim() || submit.disabled) return;
        state.busy = true;
        state.sendError = "";
        submit.disabled = true;
        const id = crypto.randomUUID(),
          text = prompt.value,
          origin = state.selected;
        if (nativeQueue) {
          try {
            if (selectedFiles.length) throw Error("Remove attachments to queue this text in " + nativeName + ".");
            render();
            await post("native-follow-up", { id: task.id, requestId: id, prompt: text });
            const current = document.querySelector("#prompt");
            if (state.selected === origin && current?.value === text) current.value = "";
          } catch (error) {
            if (state.selected === origin) state.sendError = error.message;
          } finally {
            state.busy = false;
            render();
            await sync();
          }
          return;
        }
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
            // A new explicit Send continues an interrupted task; never replay it automatically.
            recover: recoveryRequested || task?.status === "uncertain",
            files: selectedFiles.map((f) => f.id),
          };
          saveOutbox(state.owner, request);
          state.pendingSend = {
            ...request,
            origin,
            files: selectedFiles.map((file) => ({ ...file })),
            created: Date.now(),
          };
          prompt.value = "";
          render();
          const accepted = await post("tasks", request);
          // Keep the acknowledged provider while the first state refresh is in flight.
          if (
            accepted?.id === id &&
            !state.tasks.some((task) => task.id === id)
          )
            state.tasks.push(accepted);
          if (state.pendingSend?.id === id)
            state.pendingSend.acknowledged = true;
          clearOutbox();
          state.busy = false;
          fileDrafts.set(origin, []);
          if (state.selected === origin || state.selected === id) {
            const sent = new Set(request.files);
            selectedFiles = selectedFiles.filter((file) => !sent.has(file.id));
            drafts.set(id, document.querySelector("#prompt")?.value || "");
            fileDrafts.set(id, selectedFiles);
            setSelected(id);
          } else await sync();
        } catch (e) {
          state.busy = false;
          const confirmed = state.tasks.some((t) => t.id === id);
          state.sendError = confirmed
            ? ""
            : e.message + " Check conversation history before sending again.";
          if (confirmed) clearOutbox();
          else if (state.pendingSend?.id === id)
            state.pendingSend.failed = true;
          render();
          await sync();
        }
      },
    },
    queueList,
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
    el("summary", {}, "Provider account & quota"),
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
  const updateWorkspaceCard = () => {
    workspaceName.textContent =
      project.selectedOptions[0]?.textContent || "Choose workspace";
    workspaceMeta.textContent = state.runners.find(r=>r.id===runner.value)?.browser ? "Files, Git & browser" : "Files & Git";
    workspaceCard.title =
      workspaceName.textContent + " · " + workspaceMeta.textContent;
  };
  for (const control of [runner, project, mode])
    control.addEventListener("change", updateWorkspaceCard);
  updateWorkspaceCard();
  workspaceBody.append(
    el(
      "div",
      { class: "workspace-selectors" },
      ...[
        ["Machine", runner],
        ["Repository", project],
        [fixedDeployIntent ? "Permissions for next turn" : "Permissions", mode],
      ].map(([label, control]) =>
        el("label", control === runner && state.runners.filter(r => r.online).length <= 1 ? { hidden: "" } : {}, el("span", {}, label), control),
      ),
    ),
    el(
      "div",
      { class: "workspace-actions" },
      button("Files & Git", () => {
        workspaceInfo.close();
        openWorkspace(post, runner.value, { project: project.value, branch: task?.workspace?.branch, browser: state.runners.find(r=>r.id===runner.value)?.browser === true });
      }),
      state.runners.find((r) => r.id === runner.value)?.browser
        ? button("Browser", () => {
            workspaceInfo.close();
            openBrowser(post, runner.value);
          })
        : null,
    ),
    fixedDeployIntent
      ? el(
          "p",
          { class: "workspace-lock-note" },
          "Current turn: " + (task.contextImport ? "Read / plan (context import)" : [...mode.options].find((option) => option.value === task.mode)?.textContent) +
            ". Finish or stop this turn, then send with the selected permissions.",
        )
      : null,
    fixedDeployIntent && !task.contextImport
      ? button("Stop and continue with selected permissions", async () => {
          if (state.busy || state.selected !== task.id || mode.value === task.mode) return;
          const selectedMode = mode.value;
          const origin = task.id;
          state.busy = true;
          state.sendError = "";
          workspaceInfo.close();
          render();
          try {
            await post("stop", { id: origin });
            let stopped;
            for (let attempt = 0; attempt < 40; attempt++) {
              const detail = await api("task?id=" + encodeURIComponent(origin));
              if (detail.head !== origin)
                throw Error("The conversation changed. Reload it before continuing.");
              if (["cancelled", "completed", "failed", "uncertain"].includes(detail.task?.status)) {
                stopped = detail.task;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 500));
            }
            if (!stopped) throw Error("The current turn has not stopped yet. Check its status before continuing.");
            const accepted = await post("tasks", {
              id: crypto.randomUUID(),
              previous: origin,
              runner: task.runner,
              provider: task.provider,
              mode: selectedMode,
              deploy: (task.autoDeploy ?? task.deploy) === true && selectedMode !== "read-only",
              recover: true,
              prompt: "Continue the original request from the checkpoint. Check existing results and pending actions before proceeding. Do not repeat any external write whose outcome is uncertain.",
            });
            if (!state.tasks.some((item) => item.id === accepted.id))
              state.tasks.push(accepted);
            if (state.selected === origin) adoptContinuation(accepted.id, selectedMode);
          } catch (error) {
            if (state.selected === origin) state.sendError = error.message;
          } finally {
            state.busy = false;
            render();
            await sync();
          }
        }, { class: "apply-permissions" })
      : null,
    task
      ? el(
          "p",
          { class: "workspace-lock-note" },
          "The workspace stays fixed for this conversation.",
        )
      : null,
  );
  const applyPermissions = workspaceBody.querySelector(".apply-permissions");
  if (applyPermissions) {
    const updateApplyPermissions = () => {
      applyPermissions.hidden = mode.value === task.mode;
      applyPermissions.disabled = state.busy || state.connection !== "live";
    };
    mode.addEventListener("change", updateApplyPermissions);
    updateApplyPermissions();
  }
  preferencesBody.append(
    el(
      "section",
      { class: "settings-web-account" },
      el("small", {}, "Web account"),
      el("strong", {}, account),
    ),
    agentDetails,
    sidebarPreferences,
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
  root.append(
    sidebar,
    button("", () => setSidebarOpen(false), {
      class: "sidebar-backdrop",
      "aria-label": "Close sidebar",
      tabindex: "-1",
    }),
    main,
    workspaceInfo,
    preferences,
  );
  syncSidebarState();
  if (reopenWorkspace) workspaceInfo.showModal();
  else if (reopenPreferences) preferences.showModal();
  messages.scrollTop = atBottom ? messages.scrollHeight : scroll;
  const restored = focusId && document.getElementById(focusId);
  if (restored) {
    restored.focus({ preventScroll: true });
    if (selection && restored.setSelectionRange)
      restored.setSelectionRange(...selection);
  }
}
function applyProviderTheme(main, provider) {
  const allowed = ["codex", "claude", "antigravity"];
  const current = allowed.includes(provider) ? provider : "codex";
  main.dataset.provider = current;
  main.dataset.theme = current;
}
function appearanceNote() {
  return el(
    "small",
    { class: "muted" },
    "The chat appearance follows its provider.",
  );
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
  if (Date.now() < nextSyncAt) return;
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
        permissionDrafts.clear();
        fileDrafts.clear();
        selectedFiles = [];
        state.selected = "";
        state.detail = null;
        state.pendingSend = null;
        detailCache.clear();
        localStorage.removeItem("workspace.chat");
      }
      if (data.owner) localStorage.setItem("workspace.owner", data.owner);
      Object.assign(state, data, { authenticated: true });
      const selected = state.selected;
      if (selected) {
        const detail = await api("task?id=" + encodeURIComponent(selected));
        if (state.selected === selected) {
          if (detail.head && detail.head !== selected) {
            const prompt = document.querySelector("#prompt");
            if (prompt) drafts.set(detail.head, prompt.value);
            fileDrafts.set(detail.head, selectedFiles);
            const selectedMode = permissionDrafts.get(selected);
            if (selectedMode) permissionDrafts.set(detail.head, selectedMode);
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
          state.sendError = "";
          if (!state.selected) {
            state.tasks.push(received);
            setSelected(id);
          }
        }
      }
      if (
        state.pendingSend &&
        state.tasks.some((t) => t.id === state.pendingSend.id)
      )
        state.pendingSend = null;
      state.refreshError = "";
      syncFailures = 0;
      nextSyncAt = 0;
      clearTimeout(syncRetryTimer);
      updateView();
    } while (pending);
  } catch {
    if (state.authenticated) {
      state.refreshError = "Updates delayed. Retrying…";
      nextSyncAt =
        Date.now() + Math.min(30000, 1000 * 2 ** Math.min(syncFailures++, 5));
      clearTimeout(syncRetryTimer);
      syncRetryTimer = setTimeout(() => void sync(), nextSyncAt - Date.now());
      render();
    }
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
  current.onerror = async () => {
    if (source !== current) return;
    current.close();
    if (navigator.onLine) {
      try {
        const config = await api("session", {
          signal: AbortSignal.timeout(1500),
        });
        if (source !== current) return;
        if (!config.authenticated) {
          state.authenticated = false;
          state.loginMethod = config.loginMethod;
          login();
          return;
        }
      } catch {}
    }
    if (source !== current) return;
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
    const boot = document.querySelector(".boot-message");
    if (boot) boot.textContent = "Reconnecting to your workspace…";
    retry = setTimeout(initialize, 3000);
  }
}
void initialize();
setInterval(() => {
  if (!document.hidden) void sync();
}, 30000);

function earlierActivity(item, entry) {
  const dialog = el("dialog", { class: "panel-dialog" }),
    body = el("section", { class: "panel-body" });
  let before = entry.events[0]?.seq;
  const load = button("Load earlier", async () => {
    load.disabled = true;
    try {
      const data = await api(
        "task-events?id=" + encodeURIComponent(item.id) + "&before=" + before,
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
      el("strong", {}, "Earlier activity"),
      button("Close", () => dialog.close()),
    ),
    load,
    body,
  );
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  load.click();
}
setInterval(refreshElapsedTimes, 1000);
function sidebarOpen() {
  if (!document.querySelector(".sidebar")) return false;
  return matchMedia("(max-width:700px)").matches
    ? document.body.classList.contains("nav-open")
    : !document.body.classList.contains("nav-collapsed");
}
function syncSidebarState() {
  const mobile = matchMedia("(max-width:700px)").matches,
    open = sidebarOpen();
  const overlay = document.querySelector(".sidebar-backdrop"),
    main = document.querySelector("main");
  if (overlay) overlay.hidden = !mobile || !open;
  if (main) main.inert = mobile && open;
  const sidebar = document.querySelector(".sidebar");
  if (sidebar) {
    sidebar.inert = !open;
    sidebar.setAttribute("aria-hidden", String(!open));
  }
  document
    .querySelector("[data-sidebar-toggle]")
    ?.setAttribute("aria-expanded", String(open));
}
function closeMobileSidebar() {
  if (matchMedia("(max-width:700px)").matches) setSidebarOpen(false);
}
function setSidebarOpen(open) {
  if (matchMedia("(max-width:700px)").matches)
    document.body.classList.toggle("nav-open", open);
  else {
    document.body.classList.toggle("nav-collapsed", !open);
  }
  syncSidebarState();
  if (open && matchMedia("(max-width:700px)").matches)
    document.querySelector(".sidebar-close")?.focus({ preventScroll: true });
}
// Desktop starts expanded on every visit; collapsing lasts for this page only.
document.addEventListener("click", (event) => {
  if (
    matchMedia("(max-width:700px)").matches &&
    sidebarOpen() &&
    !event.target.closest(".sidebar, [data-sidebar-toggle], dialog")
  )
    setSidebarOpen(false);
});
document.addEventListener("keydown", (event) => {
  if (
    event.key === "Escape" &&
    sidebarOpen() &&
    !document.querySelector("dialog[open]")
  ) {
    setSidebarOpen(false);
    document.querySelector("[data-sidebar-toggle]")?.focus();
  }
});
addEventListener("resize", syncSidebarState);
