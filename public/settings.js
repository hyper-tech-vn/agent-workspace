import { createDialog } from "./dialog.js";
const el = (tag, attrs = {}, ...children) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const c of children.flat())
    if (c != null)
      n.append(typeof c === "string" ? document.createTextNode(c) : c);
  return n;
};
const button = (name, fn, attrs = {}) =>
  el("button", { type: "button", onclick: fn, ...attrs }, name);
export async function openSettings(api, post, runners, onSaved) {
  const { body, dialog } = createDialog("Providers & models", {
    className: "settings-dialog",
  });
  body.classList.add("settings-body");
  if (!runners.length) {
    body.append(el("p", {}, "Connect a runner to configure providers."));
    return;
  }
  const runner = el(
      "select",
      { "aria-label": "Settings runner" },
      ...runners.map((r) => el("option", { value: r.id }, r.name || r.id)),
    ),
    enabled = el("input", {
      type: "checkbox",
      "aria-label": "Auto-switch when quota is exhausted",
    }),
    list = el("div", { class: "provider-priority" }),
    notice = el("p", { role: "status" }),
    error = el("p", { role: "alert", class: "error" });
  const selectedRunner = document.querySelector("#runner")?.value;
  if (runners.some((r) => r.id === selectedRunner))
    runner.value = selectedRunner;
  else runner.value = runners.find((r) => r.online)?.id || runners[0].id;
  let policy,
    version = 0;
  function render() {
    const target = runners.find((r) => r.id === runner.value);
    list.replaceChildren(
      ...policy.order.map((id, index) => {
        const profile = target?.inventory?.providers?.[id],
          model = el(
            "select",
            { "aria-label": id + " model" },
            el("option", { value: "" }, id === "codex" ? "Default (Sol)" : "Provider default"),
          );
        const models = profile?.models?.items || [];
        for (const item of models)
          model.append(el("option", { value: item.id }, item.name));
        if (
          policy.models[id] &&
          !models.some((item) => item.id === policy.models[id])
        )
          model.append(
            el(
              "option",
              { value: policy.models[id] },
              policy.models[id] + " (saved · availability unknown)",
            ),
          );
        model.value = policy.models[id];
        model.addEventListener(
          "change",
          () => (policy.models[id] = model.value),
        );
        const move = (delta) => {
          const other = index + delta;
          [policy.order[index], policy.order[other]] = [
            policy.order[other],
            policy.order[index],
          ];
          render();
        };
        return el(
          "section",
          { class: "provider-setting" },
          el(
            "div",
            { class: "provider-setting-heading" },
            el(
              "strong",
              {},
              `${index + 1}. ${{ codex: "Codex", claude: "Claude Code", antigravity: "Antigravity" }[id] || id}`,
            ),
            button("↑", () => move(-1), {
              "aria-label": "Move " + id + " up",
              ...(index === 0 ? { disabled: "" } : {}),
            }),
            button("↓", () => move(1), {
              "aria-label": "Move " + id + " down",
              ...(index === policy.order.length - 1 ? { disabled: "" } : {}),
            }),
          ),
          el(
            "small",
            {},
            `${target?.providers?.some((p) => p.id === id) ? "Installed" : "Not installed"} · ${profile?.account?.status || "Account unavailable"}${profile?.account?.email ? " · " + profile.account.email : ""}`,
          ),
          el("label", {}, "Model", model),
          ...(models.length
            ? []
            : [
                el(
                  "small",
                  { class: "muted" },
                  "Model list unavailable. Keep the native default or refresh the native account.",
                ),
              ]),
        );
      }),
    );
  }
  const save = button(
    "Save settings",
    async () => {
      const id = runner.value;
      save.disabled = true;
      runner.disabled = true;
      error.textContent = "";
      try {
        const result = await post("provider-settings", {
          runner: id,
          policy: { ...policy, enabled: enabled.checked },
        });
        policy = result.policy;
        notice.textContent =
          "Saved. Priority applies to new conversations. Auto-switch applies to new turns; disabling also stops future switches in running turns.";
        await onSaved();
      } catch (e) {
        error.textContent = e.message;
      } finally {
        save.disabled = false;
        runner.disabled = false;
      }
    },
    { class: "primary" },
  );
  async function load() {
    const v = ++version;
    save.disabled = true;
    list.replaceChildren();
    error.textContent = "";
    notice.textContent = "Loading…";
    try {
      const result = await api(
        "provider-settings?runner=" + encodeURIComponent(runner.value),
      );
      if (v !== version || !dialog.open) return;
      policy = result.policy;
      enabled.checked = policy.enabled;
      render();
      notice.textContent = "";
      save.disabled = false;
    } catch (e) {
      if (v === version) {
        error.textContent = e.message;
        notice.textContent = "";
      }
    }
  }
  runner.addEventListener("change", load);
  body.append(
    ...(runners.length > 1 ? [el("label", {}, "Machine", runner)] : []),

    el(
      "label",
      { class: "routing-toggle" },
      enabled,
      "Auto-switch when quota is exhausted",
    ),
    el(
      "p",
      { class: "muted" },
      "Choose each provider’s model. The order below controls fallback.",
    ),
    el(
      "details",
      { class: "routing-help" },
      el("summary", {}, "How auto-switch works"),
      el(
        "p",
        {},
        "After a confirmed quota failure, continue with the next signed-in provider using the same workspace and checkpoint. Network errors and uncertain actions stop for review.",
      ),
    ),
    list,
  );
  dialog.append(
    el("footer", { class: "settings-footer" }, save, notice, error),
  );
  await load();
}
