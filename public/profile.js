const expanded = new Map();
const element = (tag, text = "", attrs = {}) => {
  const n = document.createElement(tag);
  n.textContent = text;
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
};
export function profileWidget(post, { runner, provider }) {
  const root = element("section", "", {
    class: "provider-profile",
    "aria-label": "Provider account and capabilities",
  });
  const summary = element("div"),
    details = element("details"),
    toggle = element("summary", "Skills & tools"),
    body = element("div");
  const refresh = element("button", "Sync now", { type: "button" });
  const key = [runner?.id, provider].join(":");
  details.open = expanded.get(key) === true;
  details.addEventListener("toggle", () => expanded.set(key, details.open));
  details.append(toggle, body);
  root.append(summary, details, refresh);
  function show(inventory) {
    const p = inventory?.providers?.[provider];
    summary.replaceChildren();
    body.replaceChildren();
    if (!p) {
      summary.append(
        element(
          "span",
          runner?.online ? "Reading native account…" : "Runner offline",
        ),
      );
      return;
    }
    const a = p.account,
      label =
        a.status === "signed-out"
          ? "Signed out"
          : a.status === "unavailable"
            ? "Account unavailable"
            : a.email || a.method || "Signed in · identity not exposed by CLI";
    summary.append(
      element("strong", label),
      element("small", [a.organization, a.plan].filter(Boolean).join(" · ")),
    );
    summary.append(
      element("small", [a.source, a.method].filter(Boolean).join(" · ")),
    );
    const observed = p.observedAt
      ? new Date(p.observedAt).toLocaleString()
      : "Never";
    summary.append(
      element(
        "small",
        `${runner?.online ? "Last checked" : "Offline · last observed"}: ${observed}`,
      ),
    );
    if (p.observedAt && Date.now() - p.observedAt > 120000)
      summary.append(element("small", "Stale · waiting for runner sync"));
    for (const [key, title] of [
      ["skills", "Skills / commands"],
      ["tools", "MCP servers & tools"],
    ]) {
      const section = p[key];
      body.append(
        element(
          "strong",
          `${title}: ${section.items.length} · ${section.status}`,
        ),
      );
      const list = element("ul");
      for (const item of section.items) {
        const li = element(
          "li",
          `${item.name}${item.enabled === false ? " · disabled" : ""} · ${item.status || item.source || "native"}`,
        );
        if (item.tools?.length)
          li.append(element("small", item.tools.join(", ")));
        list.append(li);
      }
      body.append(list);
      if (section.status !== "available")
        body.append(
          element(
            "small",
            "This CLI has not exposed a complete inventory. Unavailable does not mean zero.",
          ),
        );
    }
    body.append(
      element(
        "small",
        "Native settings stay on the runner. Shared skill files are re-read before each task; provider-specific skills remain scoped to that provider.",
      ),
    );
  }
  show(runner?.inventory);
  refresh.disabled = !runner?.online;
  refresh.addEventListener("click", async () => {
    refresh.disabled = true;
    refresh.textContent = "Syncing…";
    try {
      show(
        await post("control", {
          runner: runner.id,
          action: "profile",
          args: {},
        }),
      );
    } catch {
      summary.replaceChildren(
        element(
          "span",
          "Sync unavailable. The previous observation is not a current login check.",
        ),
      );
    } finally {
      refresh.disabled = !runner?.online;
      refresh.textContent = "Sync now";
    }
  });
  return root;
}
