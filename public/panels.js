import { workspaceView } from "./workspace-view.js";
import { createDialog as modal } from "./dialog.js";
import { openConnections, openArchitecture } from "./connections.js";
const el = (tag, attrs = {}, ...children) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (k === "class") n.className = v;
    else n.setAttribute(k, v);
  }
  for (const c of children.flat())
    if (c !== null && c !== undefined)
      n.append(typeof c === "string" ? document.createTextNode(c) : c);
  return n;
};
const button = (text, fn, attrs = {}) =>
  el("button", { type: "button", onclick: fn, ...attrs }, text);
export function fileCard(file) {
  const href = "/api/files/" + encodeURIComponent(file.id);
  const link = el(
    "a",
    { href: href + "?download=1", download: file.name },
    "Download",
  );
  const card = el(
    "div",
    { class: "file-card" },
    el("span", {}, file.name),
    link,
  );
  if (file.mime.startsWith("image/"))
    card.prepend(
      button(
        el("img", { src: href, alt: file.name, loading: "lazy" }),
        () => imageViewer(file),
        { "aria-label": "Open " + file.name, class: "image-thumb" },
      ),
    );
  return card;
}
export function imageViewer(file) {
  const { body } = modal(file.name),
    image = el("img", { src: "/api/files/" + file.id, alt: file.name }),
    surface = el("div", { class: "image-surface" }, image);
  let zoom = 1;
  body.append(
    el(
      "div",
      { class: "panel-toolbar" },
      button("−", () => {
        zoom = Math.max(0.25, zoom - 0.25);
        image.style.width = zoom * 100 + "%";
      }),
      button("+", () => {
        zoom = Math.min(4, zoom + 0.25);
        image.style.width = zoom * 100 + "%";
      }),
      el(
        "a",
        { href: "/api/files/" + file.id + "?download=1", download: file.name },
        "Download",
      ),
    ),
    surface,
  );
}
export function approvalCard(a, post, refresh) {
  const card = el(
    "section",
    { class: "approval-card" },
    el("strong", {}, a.title),
    a.kind === "question" ? null : el("pre", {}, JSON.stringify(a.details, null, 2)),
  );
  const questions = a.details?.questions || a.details?.input?.questions;
  const inputs = [];
  if (Array.isArray(questions))
    for (const [index, q] of questions.entries()) {
      const label = q.question || q.id;
      const input = el("input", { "aria-label": label, placeholder: "Write an answer" });
      const options = (Array.isArray(q.options) ? q.options : []).filter(
        (option) => typeof option?.label === "string" && option.label.trim(),
      );
      const choices = options.map((option, optionIndex) => {
        const choice = el("input", {
          type: q.multiSelect ? "checkbox" : "radio",
          name: a.id + "-" + index,
          id: a.id + "-" + index + "-" + optionIndex,
          value: option.label,
        });
        return { choice, option };
      });
      const fieldset = el("fieldset", { class: "approval-question" }, el("legend", {}, label));
      for (const { choice, option } of choices)
        fieldset.append(el(
          "label", { class: "approval-option" }, choice,
          el("span", {}, el("strong", {}, option.label),
            option.description ? el("small", {}, option.description) : null),
        ));
      if (!choices.length || a.provider !== "codex" || q.isOther) {
        if (choices.length) {
          input.setAttribute("aria-label", "Other answer: " + label);
          input.placeholder = "Or write your own answer";
        }
        input.addEventListener("input", () => {
          if (input.value.trim())
            for (const { choice } of choices) choice.checked = false;
        });
        for (const { choice } of choices)
          choice.addEventListener("change", () => { input.value = ""; });
        fieldset.append(input);
      }
      card.append(fieldset);
      inputs.push([q, () => {
        const custom = input.value.trim();
        if (custom) return [custom];
        return choices.filter(({ choice }) => choice.checked).map(({ choice }) => choice.value);
      }]);
    }
  const fields = [];
  if (a.kind === "form") {
    for (const [key, field] of Object.entries(
      a.details?.requestedSchema?.properties || {},
    )) {
      let input;
      if (Array.isArray(field.enum)) {
        input = el(
          "select",
          { "aria-label": field.title || key },
          el("option", { value: "" }, "Choose…"),
          ...field.enum.map((value, index) =>
            el(
              "option",
              { value: String(index) },
              String(field.enumNames?.[index] || value),
            ),
          ),
        );
      } else if (field.type === "boolean") {
        input = el(
          "select",
          { "aria-label": field.title || key },
          el("option", { value: "" }, "Choose…"),
          el("option", { value: "true" }, "Yes"),
          el("option", { value: "false" }, "No"),
        );
      } else
        input = el("input", {
          "aria-label": field.title || key,
          type: ["number", "integer"].includes(field.type) ? "number" : "text",
        });
      card.append(el("label", {}, field.title || key, input));
      fields.push({ key, field, input });
    }
  }
  const error = el("p", { class: "error" }),
    send = async (allow) => {
      for (const b of card.querySelectorAll("button")) b.disabled = true;
      try {
        const data = { id: a.id, allow };
        if (allow && a.kind === "form") {
          data.input = {};
          for (const { key, field, input } of fields) {
            if (
              input.value === "" &&
              a.details.requestedSchema.required?.includes(key)
            )
              throw Error("Choose or enter " + key);
            if (input.value === "") continue;
            data.input[key] = field.enum
              ? field.enum[Number(input.value)]
              : field.type === "boolean"
                ? input.value === "true"
                : ["number", "integer"].includes(field.type)
                  ? Number(input.value)
                  : input.value;
          }
        }
        if (allow && inputs.length) {
          const responses = inputs.map(([q, read]) => [q, read()]);
          if (responses.some(([, answers]) => !answers.length))
            throw Error("Choose or write an answer for each question");
          data.answers = Object.fromEntries(
            responses.map(([q, answers]) => [q.id || q.question, { answers }]),
          );
          if (a.provider === "claude")
            data.input = {
              ...a.details.input,
              answers: Object.fromEntries(
                responses.map(([q, answers]) => [q.question, answers.join(", ")]),
              ),
            };
        }
        await post("approval", data);
        await refresh();
      } catch (e) {
        error.textContent = e.message;
        for (const b of card.querySelectorAll("button")) b.disabled = false;
      }
    };
  card.append(
    el(
      "div",
      { class: "panel-toolbar" },
      button(
        inputs.length
          ? "Send answer"
          : a.choices?.includes("allow-turn")
            ? "Allow this turn"
            : "Allow once",
        () => send(true),
      ),
      button(a.kind === "question" ? "Skip" : "Deny", () => send(false)),
    ),
    error,
  );
  return card;
}
export async function openWorkspace(post, runner, initial = {}) {
  const { body, dialog } = modal("Workspace"),
    error = el("p", { class: "error" }),
    view = el("div", { class: "workspace-view" }),
    project = el("select", { "aria-label": "Repository" }),
    worktree = el("select", { "aria-label": "Worktree" }),
    status = el("pre", { class: "git-status" }),
    actions = el("div", { class: "panel-toolbar" });
  dialog.classList.add("workspace-panel");
  const tools = el(
    "details",
    { class: "workspace-tools" },
    el("summary", {}, "Repository options"),
    status,
    actions,
  );
  body.append(
    el(
      "div",
      { class: "workspace-location" },
      el("label", {}, "Repository", project),
      el("label", {}, "Worktree", worktree),
    ),
    error,
    view,
    tools,
  );
  const control = (action, args = {}) =>
    post("control", { runner, action, args });
  tools.append(
    el(
      "div",
      { class: "panel-toolbar" },
      ...(initial.browser
        ? [
            button("Browser", () => {
              dialog.close();
              openBrowser(post, runner);
            }),
          ]
        : []),
      button("Connect repositories", () => openConnections(post, runner, load)),
      button("Architecture", () => openArchitecture(post, runner)),
    ),
  );
  let projects = [],
    explorer,
    selectionVersion = 0,
    browseVersion = 0;
  const showError = (e) => {
    error.textContent = e.message;
  };
  async function browse() {
    const version = ++browseVersion,
      selectedProject = project.value,
      selectedWorktree = worktree.value;
    explorer?.destroy();
    const active = workspaceView({
      isGit:
        projects
          .find((p) => p.id === selectedProject)
          ?.worktrees.find((w) => w.id === selectedWorktree)?.kind !== "folder",
      list: (path) =>
        control("browse", {
          project: selectedProject,
          worktree: selectedWorktree,
          path,
        }),
      diff: (args) =>
        control("git-diff", {
          project: selectedProject,
          worktree: selectedWorktree,
          ...args,
        }),
    });
    explorer = active;
    view.replaceChildren(active.element);
    await active.load();
    if (version !== browseVersion) active.destroy();
  }
  dialog.addEventListener("close", () => explorer?.destroy());
  async function gitOperation(operation) {
    try {
      error.textContent = "";
      const plan = await control("git-plan", {
          project: project.value,
          worktree: worktree.value,
          operation,
        }),
        review = el(
          "section",
          { class: "approval-card" },
          el("strong", {}, "Review Git operation"),
          el("pre", {}, JSON.stringify(plan, null, 2)),
        );
      review.append(
        button("Execute this plan", async (event) => {
          event.currentTarget.disabled = true;
          try {
            const result = await control("git-apply", { planId: plan.id });
            review.append(el("pre", {}, JSON.stringify(result, null, 2)));
            await load();
          } catch (e) {
            showError(e);
          }
        }),
      );
      view.prepend(review);
    } catch (e) {
      showError(e);
    }
  }
  async function selected() {
    const version = ++selectionVersion;
    ++browseVersion;
    status.textContent = "Loading worktree…";
    actions.replaceChildren();
    view.replaceChildren(el("p", { class: "muted" }, "Loading workspace…"));
    error.textContent = "";
    try {
      const s = await control("git-status", {
        project: project.value,
        worktree: worktree.value,
      });
      if (version !== selectionVersion) return;
      if (s.kind === "folder") {
        status.textContent = "FOLDER · original files · Git not initialized";
        actions.replaceChildren();
        await browse();
        return;
      }
      status.textContent = `${s.kind === "main" ? "MAIN — protected" : "FEATURE"} · ${s.branch}\n${s.head}\n${s.changes || "Clean working tree"}`;
      actions.replaceChildren(
        button("Update main (fast-forward)", () => gitOperation("sync-main")),
      );
      if (s.kind === "feature")
        actions.append(
          button("Merge main → feature", () => gitOperation("merge-main")),
          button("Push feature", () => gitOperation("push-feature")),
          button("Merge feature → main (PR)", () => gitOperation("merge-pr")),
          button("Clean merged feature", () => gitOperation("cleanup")),
        );
      await browse();
    } catch (e) {
      showError(e);
    }
  }
  async function fillWorktrees(preferred = "main") {
    worktree.replaceChildren();
    const p = projects.find((p) => p.id === project.value);
    if (!p || p.empty) {
      status.textContent = p?.empty
        ? "Empty repository — no base commit yet. Initialize it through an explicit repository task first."
        : "Connect a folder or GitHub repository to start.";
      actions.replaceChildren();
      view.replaceChildren();
      return;
    }
    for (const w of p?.worktrees || [])
      worktree.append(
        el(
          "option",
          { value: w.id },
          `${w.kind === "folder" ? "folder · no Git" : w.kind === "main" ? "main" : w.branch}${w.protected && w.kind !== "main" ? " · imported/protected" : ""}`,
        ),
      );
    worktree.value = (p?.worktrees || []).some((w) => w.id === preferred)
      ? preferred
      : p?.worktrees[0]?.id || "main";
    await selected();
  }
  async function load() {
    const data = await control("workspaces");
    projects = data.projects;
    const old = project.value || initial.project,
      oldWorktree =
        worktree.value ||
        projects
          .find((p) => p.id === old)
          ?.worktrees.find((w) => w.branch === initial.branch)?.id ||
        "main";
    project.replaceChildren(
      ...projects.map((p) => el("option", { value: p.id }, p.name)),
    );
    if (projects.some((p) => p.id === old)) project.value = old;
    await fillWorktrees(project.value === old ? oldWorktree : "main");
  }
  project.addEventListener("change", () => void fillWorktrees("main"));
  worktree.addEventListener("change", () => void selected());
  await load().catch(showError);
}
export function openBrowser(post, runner) {
  const { dialog, body } = modal("Browser"),
    token =
      sessionStorage.getItem("workspace.browser-token") || crypto.randomUUID();
  sessionStorage.setItem("workspace.browser-token", token);
  let active = false,
    busy = false,
    closed = false;
  const status = el("p", { role: "status" }),
    error = el("p", { class: "error", role: "alert" }),
    address = el("input", {
      "aria-label": "Browser address",
      placeholder: "https://…",
    }),
    image = el("img", { alt: "Remote browser", class: "browser-image" }),
    text = el("input", {
      type: "password",
      "aria-label": "Type directly into browser",
      autocomplete: "off",
      placeholder: "Click a field in the image, then type here",
    });
  dialog.classList.add("browser-panel");
  image.hidden = true;
  const empty = el(
    "div",
    { class: "browser-empty" },
    "Take control to view and use the browser.",
  );
  const take = button("Take control", () => act(active ? "release" : "take"));
  function showImage(value) {
    if (!value) return;
    image.src = value;
    image.hidden = false;
    empty.hidden = true;
  }
  function setBusy(value) {
    busy = value;
    status.textContent = value ? "Browser request in progress…" : "";
    for (const control of body.querySelectorAll("button, input"))
      control.disabled = value || (control !== take && !active);
    image.setAttribute("aria-disabled", String(value));
    image.style.cursor = value ? "wait" : "";
  }
  async function act(action, values = {}, polling = false) {
    if (busy) return;
    setBusy(true);
    if (!polling) error.textContent = "";
    let request = action;
    let succeeded = false;
    try {
      const result = await post("control", {
        runner,
        action: "browser",
        args: { action, token, ...values },
      });
      succeeded = true;
      if (action === "take") active = true;
      if (action === "release") active = false;
      showImage(result.image);
      take.textContent = active ? "Return control to agent" : "Take control";
      if (active && !closed && !["screenshot", "status"].includes(action)) {
        request = "screenshot";
        const shot = await post("control", {
          runner,
          action: "browser",
          args: { action: "screenshot", token },
        });
        showImage(shot.image);
      }
      return true;
    } catch {
      if (!polling || !error.textContent)
        error.textContent = `Browser ${request} request failed. Inspect the screen before repeating any action.`;
      return succeeded;
    } finally {
      setBusy(false);
      if (closed && active && action !== "release") void act("release");
    }
  }
  image.addEventListener("click", (e) => {
    if (!active || busy) return;
    const r = image.getBoundingClientRect();
    void act("click", {
      x: ((e.clientX - r.left) * image.naturalWidth) / r.width,
      y: ((e.clientY - r.top) * image.naturalHeight) / r.height,
    });
  });
  body.append(
    el(
      "p",
      {},
      "Take over when you need to sign in. Return control when finished.",
    ),
    take,
    status,
    error,
    el(
      "form",
      {
        onsubmit: (e) => {
          e.preventDefault();
          if (active) void act("navigate", { url: address.value });
        },
      },
      address,
      el("button", { type: "submit" }, "Open"),
      button("Refresh image", () => act("screenshot")),
    ),
    image,
    empty,
    el(
      "details",
      { class: "browser-keyboard" },
      el("summary", {}, "Keyboard & typing"),
      el(
        "form",
        {
          onsubmit: async (e) => {
            e.preventDefault();
            if (
              active &&
              text.value &&
              (await act("type", { text: text.value }))
            )
              text.value = "";
          },
        },
        text,
        el("button", { type: "submit" }, "Type into browser"),
      ),
      el(
        "div",
        { class: "panel-toolbar" },
        ...[
          "Tab",
          "Shift+Tab",
          "Enter",
          "Backspace",
          "Escape",
          "ControlOrMeta+A",
        ].map((key) => button(key, () => active && act("key", { key }))),
        button("Scroll up", () => active && act("scroll", { delta: -500 })),
        button("Scroll down", () => active && act("scroll", { delta: 500 })),
      ),
    ),
  );
  const poll = setInterval(() => {
    if (active && !busy && document.visibilityState === "visible")
      void act("screenshot", {}, true);
  }, 5000);
  dialog.addEventListener("close", () => {
    closed = true;
    clearInterval(poll);
    if (active && !busy) void act("release");
  });
  void act("status");
}
