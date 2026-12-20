const cache = new Map(),
  inFlight = new Map();
const element = (tag, text = "", attrs = {}) => {
  const node = document.createElement(tag);
  node.textContent = text;
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
};
const number = (value) =>
  Number.isFinite(value)
    ? new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(
        value,
      )
    : "—";
const percentage = (w) =>
  Number.isFinite(w.remainingPercent)
    ? `${number(w.remainingPercent)}% còn lại`
    : Number.isFinite(w.usedPercent)
      ? `${number(w.usedPercent)}% đã dùng`
      : "Chưa có số liệu";
const time = (value) =>
  value
    ? new Date(value).toLocaleString(undefined, { timeZoneName: "short" })
    : null;
export function usageWidget(post, { runner, provider, taskId, context }) {
  const root = element("section", "", {
      class: "provider-usage",
      "aria-label": "Provider quota and context",
    }),
    summary = element("span", "Đang đọc quota…"),
    button = element("button", "Quota & context", { type: "button" });
  root.append(summary, button);
  const key = [runner, provider, taskId || ""].join(":");
  async function fetchUsage(force = false) {
    if (!runner || !provider) return null;
    const old = cache.get(key);
    if (!force && old && Date.now() - old.fetchedAt < 30000) return old.data;
    if (inFlight.has(key)) return inFlight.get(key);
    const promise = post("control", {
      runner,
      action: "usage",
      args: { provider, taskId, force },
    })
      .then((data) => {
        cache.set(key, { data, fetchedAt: Date.now() });
        return data;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    return promise;
  }
  function compact(data) {
    if (!data) {
      summary.textContent = "Chọn runner để xem quota";
      return;
    }
    const parts = (data.windows || [])
      .slice(0, 2)
      .map((w) => `${w.group} ${w.label}: ${percentage(w)}`);
    const c =
      context && (!data.context || context.observedAt > data.context.observedAt)
        ? context
        : data.context;
    if (c && Number.isFinite(c.limitTokens))
      parts.push(
        `Context ${number(c.usedTokens)} / ${number(c.limitTokens)}${c.precision === "provider-estimate" ? " · ước tính từ CLI" : ""}`,
      );
    summary.textContent = parts.join(" · ") || "Provider chưa cung cấp số liệu";
    if (data.status === "stale") summary.textContent += " · dữ liệu cũ";
    summary.title = `${data.source || "Native CLI"} · ${time(data.observedAt) || "Chưa cập nhật"}`;
  }
  button.addEventListener("click", async () => {
    const dialog = element("dialog", "", {
        class: "panel-dialog usage-dialog",
      }),
      header = element("header"),
      heading = element("strong", `${provider} · Quota & context`),
      close = element("button", "Close", { type: "button" }),
      body = element("section", "Đang đọc dữ liệu…", { class: "panel-body" });
    close.addEventListener("click", () => dialog.close());
    header.append(heading, close);
    dialog.append(header, body);
    dialog.addEventListener("close", () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
    async function show(force = false) {
      try {
        const data = await fetchUsage(force);
        compact(data);
        body.replaceChildren();
        body.append(
          element(
            "p",
            "Quota tài khoản được dùng chung với CLI và các ứng dụng khác của provider.",
          ),
        );
        if (!data) {
          body.append(element("p", "Chọn một runner đang online."));
          return;
        }
        body.append(
          element(
            "p",
            `Nguồn: ${data.source} · Cập nhật: ${time(data.observedAt) || "Chưa có"}`,
            { class: "muted" },
          ),
        );
        if (data.reason)
          body.append(element("p", data.reason, { class: "muted" }));
        if (!data.windows?.length)
          body.append(
            element(
              "p",
              "Quota: chưa được provider cung cấp; không có nghĩa là còn 100% hoặc không giới hạn.",
            ),
          );
        for (const w of data.windows || []) {
          const section = element("section", "", { class: "quota-window" });
          section.append(
            element("strong", `${w.group} · ${w.label}`),
            element("p", percentage(w)),
          );
          const value = Number.isFinite(w.remainingPercent)
            ? 100 - w.remainingPercent
            : w.usedPercent;
          if (Number.isFinite(value)) {
            const meter = element("progress", "", {
              max: "100",
              value: String(Math.min(100, Math.max(0, value))),
              "aria-label": `${w.group} ${w.label}`,
            });
            section.append(meter);
          }
          section.append(
            element(
              "p",
              w.resetsAt
                ? `Reset: ${time(w.resetsAt)}${w.resetsAt <= Date.now() ? " · Đã tới giờ reset, cần làm mới" : ""}`
                : w.resetLabel
                  ? `Reset theo CLI: ${w.resetLabel}`
                  : "Provider chưa trả thời điểm reset",
              { class: "muted" },
            ),
          );
          body.append(section);
        }
        if (data.credits)
          body.append(
            element(
              "p",
              data.credits.unlimited
                ? "Credits: provider báo không giới hạn"
                : data.credits.balance !== null
                  ? `Credits: ${data.credits.balance}`
                  : "Credits: chưa có số dư",
            ),
          );
        const c =
          context &&
          (!data.context || context.observedAt > data.context.observedAt)
            ? context
            : data.context;
        body.append(element("h3", "Context của phiên đã chọn"));
        if (c) {
          body.append(
            element(
              "p",
              `${c.model ? c.model + " · " : ""}${number(c.usedTokens)} / ${number(c.limitTokens)} tokens${Number.isFinite(c.percent) ? " · " + number(c.percent) + "%" : ""}`,
            ),
          );
          body.append(
            element(
              "p",
              `${c.precision === "provider-estimate" ? "Token đang dùng là ước tính do CLI cung cấp. " : ""}${c.source} · ${time(c.observedAt)}`,
              { class: "muted" },
            ),
          );
          for (const category of c.categories || [])
            body.append(
              element(
                "p",
                `${category.name}: ${number(category.tokens)}${category.kind === "deferred" ? " · deferred, chưa chiếm context" : category.kind === "buffer" ? " · dự phòng compact" : ""}`,
              ),
            );
        } else
          body.append(
            element(
              "p",
              "Chưa có báo cáo context native cho phiên/provider này. Không dùng token cộng dồn hoặc dung lượng tối đa của model để thay thế.",
            ),
          );
        const refresh = element("button", "Làm mới", { type: "button" });
        refresh.addEventListener("click", () => {
          refresh.disabled = true;
          void show(true);
        });
        body.append(refresh);
      } catch (error) {
        body.replaceChildren(element("p", error.message, { class: "error" }));
      }
    }
    void show();
  });
  void fetchUsage()
    .then(compact)
    .catch(() => {
      summary.textContent = "Chưa đọc được quota native";
    });
  return root;
}
