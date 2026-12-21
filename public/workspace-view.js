const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs))
    node.setAttribute(key, value);
  for (const child of children.flat())
    if (child != null)
      node.append(
        typeof child === "string" ? document.createTextNode(child) : child,
      );
  return node;
};
const button = (text, run, attrs = {}) => {
  const node = el("button", { type: "button", ...attrs }, text);
  node.onclick = run;
  return node;
};
export function workspaceView({ list, diff, isGit = true }) {
  const expanded = new Set();
  let disposed = false,
    epoch = 0,
    previewEpoch = 0,
    mode = "files",
    selected;
  const element = el("section", { class: "workspace-explorer" }),
    toolbar = el("div", { class: "workspace-view-toolbar" }),
    navigation = el("div", {
      class: "workspace-view-tabs",
      role: "tablist",
      "aria-label": "Workspace view",
    }),
    tree = el("nav", { class: "workspace-tree", "aria-label": "Folder tree" }),
    preview = el("section", {
      class: "workspace-preview",
      "aria-label": "File preview",
    }),
    panes = el("div", { class: "workspace-panes" }, tree, preview),
    scope = el(
      "select",
      { "aria-label": "Diff scope" },
      el("option", { value: "all" }, "All changes"),
      el("option", { value: "unstaged" }, "Unstaged & new files"),
      el("option", { value: "staged" }, "Staged"),
      el("option", { value: "branch" }, "Committed feature → main"),
    );
  function setPane(value) {
    element.dataset.pane = value;
  }
  function previewHeader(path) {
    return el(
      "header",
      {},
      button("←", () => setPane("tree"), {
        class: "workspace-preview-back",
        "aria-label": mode === "changes" ? "Back to changes" : "Back to files",
      }),
      el("strong", {}, path),
      el("span", { class: "muted" }, "Read only"),
    );
  }
  function message(text) {
    preview.replaceChildren(
      el("p", { class: "workspace-preview-empty muted" }, text),
    );
  }
  const tabs = [
    button("Files", () => setMode("files"), { role: "tab" }),
    button("Changes", () => setMode("changes"), { role: "tab" }),
  ];
  navigation.append(...(isGit ? tabs : [tabs[0]]));
  for (const [index, tab] of tabs.entries())
    tab.onkeydown = (event) => {
      const next =
        event.key === "ArrowRight"
          ? (index + 1) % tabs.length
          : event.key === "ArrowLeft"
            ? (index + tabs.length - 1) % tabs.length
            : event.key === "Home"
              ? 0
              : event.key === "End"
                ? tabs.length - 1
                : null;
      if (next !== null && isGit) {
        event.preventDefault();
        tabs[next].click();
        tabs[next].focus();
      }
    };
  toolbar.append(
    navigation,
    scope,
    button("↻", () => load(), { "aria-label": "Refresh workspace" }),
  );
  element.append(toolbar, panes);
  function setMode(value) {
    mode = value;
    scope.hidden = mode !== "changes";
    for (const [i, tab] of tabs.entries())
      tab.setAttribute(
        "aria-selected",
        String((i === 0 ? "files" : "changes") === mode),
      );
    void load();
  }
  function select(node) {
    selected?.removeAttribute("aria-current");
    selected = node;
    node.setAttribute("aria-current", "true");
    setPane("preview");
  }
  async function showFile(entry, node) {
    const request = ++previewEpoch;
    select(node);
    message("Loading file…");
    try {
      const data = await list(entry.path);
      if (disposed || request !== previewEpoch) return;
      preview.replaceChildren(
        previewHeader(entry.path),
        el(
          "pre",
          { class: "workspace-code" },
          el("code", {}, data.text ?? "Choose a text file."),
        ),
      );
    } catch (error) {
      if (!disposed && request === previewEpoch) message(error.message);
    }
  }
  function entries(items, token) {
    const group = el("ul", {});
    for (const item of [...items]
      .filter((i) => i.name !== ".DS_Store")
      .sort(
        (a, b) =>
          Number(b.directory) - Number(a.directory) ||
          a.name.localeCompare(b.name),
      )) {
      const row = el("li", {});
      if (item.directory) {
        const children = el("div", {}),
          folder = el(
            "details",
            {},
            el("summary", { title: item.name }, item.name),
            children,
          );
        let loaded = false;
        folder.addEventListener("toggle", async () => {
          if (!folder.open) {
            expanded.delete(item.path);
            return;
          }
          expanded.add(item.path);
          if (loaded || disposed) return;
          loaded = true;
          children.replaceChildren(
            el("p", { class: "muted tree-loading" }, "Loading…"),
          );
          try {
            const data = await list(item.path);
            if (disposed || token !== epoch) return;
            children.replaceChildren(entries(data.entries || [], token));
          } catch (error) {
            if (disposed || token !== epoch) return;
            loaded = false;
            children.replaceChildren(
              el("p", { class: "error tree-loading" }, error.message),
            );
          }
        });
        folder.open = expanded.has(item.path);
        row.append(folder);
      } else {
        const file = button(item.name, () => showFile(item, file), {
          class: "workspace-file",
          title: item.name,
        });
        row.append(file);
      }
      group.append(row);
    }
    return group;
  }
  async function showDiff(file, node) {
    const request = ++previewEpoch,
      chosen = scope.value;
    select(node);
    message("Loading diff…");
    try {
      const data = await diff({ scope: chosen, path: file.path });
      if (disposed || request !== previewEpoch) return;
      const code = el("pre", { class: "workspace-code workspace-patch" });
      const lines = (data.text || "No text diff is available.").split("\n");
      let shortened = lines.length > 3000;
      for (const line of lines.slice(0, 3000)) {
        shortened ||= line.length > 8000;
        code.append(
          el(
            "span",
            {
              class: line.startsWith("@@")
                ? "diff-hunk"
                : line.startsWith("+++") || line.startsWith("---")
                  ? "diff-header"
                  : line.startsWith("+")
                    ? "diff-added"
                    : line.startsWith("-")
                      ? "diff-removed"
                      : "diff-context",
            },
            line.length > 8000 ? line.slice(0, 8000) + " …" : line || " ",
          ),
        );
      }
      preview.replaceChildren(previewHeader(file.path), code);
      if (data.truncated || shortened)
        preview.append(
          el(
            "p",
            { class: "muted" },
            "Preview limit reached. Open the file for more context.",
          ),
        );
    } catch (error) {
      if (!disposed && request === previewEpoch) message(error.message);
    }
  }
  async function load() {
    const token = ++epoch;
    ++previewEpoch;
    selected = null;
    setPane("tree");
    tree.replaceChildren(el("p", { class: "muted" }, "Loading…"));
    message(
      mode === "files"
        ? "Choose a file from the tree."
        : "Choose a changed file to see its diff.",
    );
    try {
      if (mode === "files") {
        const data = await list("");
        if (disposed || token !== epoch) return;
        tree.replaceChildren(entries(data.entries || [], token));
        if ((data.entries || []).length >= 300)
          tree.append(
            el(
              "p",
              { class: "muted" },
              "Showing up to 300 entries per folder.",
            ),
          );
      } else {
        const data = await diff({ scope: scope.value });
        if (disposed || token !== epoch) return;
        const files = el("ul", {});
        for (const file of data.files || []) {
          const choice = button(
            [file.status, file.path].join("  "),
            () => showDiff(file, choice),
            { class: "workspace-file", title: file.path },
          );
          files.append(el("li", {}, choice));
        }
        tree.replaceChildren(
          el(
            "p",
            { class: "workspace-change-count muted" },
            `${data.files?.length || 0} changed files`,
          ),
          files,
        );
        if (!data.files?.length)
          message(data.note || "No changes in this view.");
        if (data.truncated)
          tree.append(
            el("p", { class: "muted" }, "File list preview limit reached."),
          );
      }
    } catch (error) {
      if (!disposed && token === epoch)
        tree.replaceChildren(el("p", { class: "error" }, error.message));
    }
  }
  scope.onchange = () => load();
  scope.hidden = true;
  tabs[0].setAttribute("aria-selected", "true");
  tabs[1].setAttribute("aria-selected", "false");
  setPane("tree");
  return {
    element,
    load,
    destroy() {
      disposed = true;
      ++epoch;
      ++previewEpoch;
    },
  };
}
