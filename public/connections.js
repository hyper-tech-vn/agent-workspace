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
const button = (label, fn) =>
  el("button", { type: "button", onclick: fn }, label);
function panel(title) {
  const body = el("section", { class: "panel-body" }),
    dialog = el(
      "dialog",
      { class: "panel-dialog" },
      el(
        "header",
        {},
        el("strong", {}, title),
        button("Close", () => dialog.close()),
      ),
      body,
    );
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return { body, dialog };
}

export async function openConnections(
  post,
  runner,
  onConnected = async () => {},
) {
  const { body, dialog } = panel("Connect repositories"),
    control = (action, args = {}) => post("control", { runner, action, args });
  const error = el("p", { class: "error", role: "alert" }),
    account = el("p", { role: "status" }, "Checking native GitHub account…"),
    details = el(
      "details",
      {},
      el("summary", {}, "Runner folders & connection details"),
    ),
    progress = el("pre", { class: "file-preview", role: "status" }),
    jobs = el("div");
  let closed = false,
    polling = false,
    starting = false,
    listVersion = 0,
    current = null,
    owner,
    checks = [];
  const folder = el("input", {
    "aria-label": "Folder on runner",
    placeholder: "/path/to/repository-or-parent",
  });
  const connect = async (args) => {
    if (starting || current?.status === "running") {
      error.textContent =
        "A connection is already running. Inspect its status before starting another.";
      return;
    }
    starting = true;
    error.textContent = "";
    try {
      const job = await control("connect-repository", {
        ...args,
        requestId: crypto.randomUUID(),
      });
      show(job);
    } catch (e) {
      error.textContent = e.message;
    } finally {
      starting = false;
    }
  };
  const folderButton = button("Connect folder", () =>
    connect({ kind: "folder", path: folder.value }),
  );
  const github = el("section"),
    repoList = el("div", { class: "repository-choices" });
  const show = (job) => {
    current = job;
    progress.textContent = `${job.kind} · ${job.status}\n${(job.projects || []).map((p) => `${p.id}: ${p.status}${p.empty ? " · empty" : ""}${p.readOnly ? " · read-only" : ""}`).join("\n")}\n${job.error || job.note || "You can close this page. Connection continues on the runner."}`;
  };
  async function list() {
    const selectedOwner = owner.value,
      version = ++listVersion;
    error.textContent = "";
    repoList.replaceChildren(el("p", {}, "Loading repositories…"));
    try {
      const data = await control("github-repositories", {
        owner: selectedOwner,
      });
      if (version !== listVersion || owner.value !== selectedOwner || closed)
        return;
      checks = data.repositories.map((p) => {
        const input = el("input", {
          type: "checkbox",
          value: p.name,
          "aria-label": p.fullName,
        });
        return { p, input };
      });
      repoList.replaceChildren(
        button("Select all", () => {
          for (const x of checks) x.input.checked = true;
        }),
        button("Clear selection", () => {
          for (const x of checks) x.input.checked = false;
        }),
        ...checks.map(({ p, input }) =>
          el(
            "label",
            { class: "repository-choice" },
            input,
            el(
              "span",
              {},
              p.fullName +
                (p.empty ? " · empty" : p.writable ? "" : " · read-only"),
              el("small", {}, p.description),
            ),
          ),
        ),
        button("Connect selected repositories", () =>
          connect({
            kind: "github",
            owner: selectedOwner,
            names: checks.filter((x) => x.input.checked).map((x) => x.p.name),
          }),
        ),
      );
      if (data.truncated)
        repoList.append(
          el("p", {}, "List limited to 1,000 accessible repositories."),
        );
    } catch (e) {
      if (version !== listVersion || owner.value !== selectedOwner || closed)
        return;
      repoList.replaceChildren();
      error.textContent = e.message;
    }
  }
  async function load() {
    try {
      const status = await control("connections");
      if (closed) return;
      account.textContent = status.account
        ? "GitHub account on runner: " + status.account.login
        : "Unable to verify GitHub account on this runner. Check native CLI sign-in and network.";
      details.replaceChildren(
        el("summary", {}, "Runner folders & connection details"),
        el("p", {}, status.note),
        el("p", {}, "Allowed folder roots: " + status.roots.join(", ")),
      );
      if (status.organizationsStatus === "partial")
        details.append(
          el(
            "p",
            {},
            "Organization list is incomplete. Check native GitHub access and network, then refresh.",
          ),
        );
      github.replaceChildren(el("h3", {}, "GitHub"));
      if (status.account) {
        const priorOwner = owner?.value;
        owner = el(
          "select",
          { "aria-label": "GitHub owner" },
          ...[status.account, ...status.organizations].map((o) =>
            el("option", { value: o.login }, o.login),
          ),
        );
        if ([...owner.options].some((o) => o.value === priorOwner))
          owner.value = priorOwner;
        owner.addEventListener("change", () => {
          listVersion++;
          checks = [];
          repoList.replaceChildren();
        });
        github.append(
          el(
            "div",
            { class: "panel-toolbar" },
            owner,
            button("List repositories", list),
          ),
          repoList,
        );
      } else
        github.append(
          el(
            "p",
            {},
            "If native GitHub CLI is not signed in, run this on the runner and complete its browser sign-in. Otherwise check the network, then refresh:",
          ),
          el("pre", { class: "file-preview" }, status.nativeLoginCommand),
          button("Refresh GitHub account", load),
        );
      jobs.replaceChildren(
        ...status.jobs.map((job) =>
          button(
            `${job.kind} · ${job.status} · ${new Date(job.started).toLocaleString()}`,
            () => show(job),
          ),
        ),
      );
      if (!current && status.jobs.length) show(status.jobs[0]);
    } catch (e) {
      error.textContent = e.message;
    }
  }
  body.append(
    account,
    details,
    el("h3", {}, "Existing folder"),
    el(
      "p",
      {},
      "Use a folder on this runner. Original files and Git changes stay intact; Git is not initialized automatically.",
    ),
    el("div", { class: "panel-toolbar" }, folder, folderButton),
    github,
    error,
    progress,
    el("h3", {}, "Recent connections"),
    jobs,
  );
  const timer = setInterval(async () => {
    if (
      closed ||
      polling ||
      document.visibilityState !== "visible" ||
      current?.status !== "running"
    )
      return;
    polling = true;
    try {
      const previous = current.status;
      show(await control("connection-status", { id: current.id }));
      if (previous === "running" && current.status === "completed") {
        await onConnected();
        await load();
      }
    } catch (e) {
      error.textContent = e.message;
    } finally {
      polling = false;
    }
  }, 2000);
  dialog.addEventListener("close", () => {
    closed = true;
    clearInterval(timer);
  });
  await load();
}

export async function openArchitecture(post, runner) {
  const { body } = panel("Repository architecture"),
    control = (action, args = {}) => post("control", { runner, action, args });
  const status = el(
      "p",
      { role: "status" },
      "Reading connected repository revisions…",
    ),
    view = el("div");
  body.append(status, view);
  try {
    const catalog = await control("repository-catalog");
    status.textContent = `${catalog.repositories.length} connected repositories · ${new Date(catalog.observedAt).toLocaleString()}`;
    body.append(el("p", {}, catalog.guidance));
    for (const p of catalog.repositories) {
      const card = el(
        "section",
        { class: "approval-card" },
        el("strong", {}, p.name),
        el(
          "p",
          {},
          `${p.status} · base: ${p.baseBranch || "no Git"}${p.writable ? "" : " · read-only"}`,
        ),
        el(
          "p",
          {},
          p.summary ||
            "Architecture summary not configured; read current source below.",
        ),
        el(
          "p",
          {},
          "Depends on: " + (p.dependencies.join(", ") || "not declared"),
        ),
        el(
          "small",
          {},
          `${p.revision || "No base revision"}${p.summaryStale ? " · summary source changed; verify current files" : ""}`,
        ),
      );
      const docs = el("div");
      if (["connected", "folder"].includes(p.status))
        card.append(
          button("Read current instructions and architecture", async () => {
            docs.replaceChildren(el("p", {}, "Reading source…"));
            try {
              const context = await control("repository-context", {
                project: p.id,
              });
              docs.replaceChildren(
                ...context.documents.map((d) =>
                  el(
                    "details",
                    {},
                    el(
                      "summary",
                      {},
                      d.path + (d.truncated ? " · truncated" : ""),
                    ),
                    el("small", {}, d.hash || "Unavailable"),
                    el(
                      "pre",
                      { class: "file-preview" },
                      d.text ||
                        "Read this file through Workspace if available.",
                    ),
                  ),
                ),
              );
            } catch (e) {
              docs.textContent = e.message;
            }
          }),
        );
      card.append(docs);
      view.append(card);
    }
  } catch (e) {
    status.textContent = e.message;
  }
}
