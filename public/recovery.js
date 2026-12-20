const KEY = "workspace.outbox";
export function readOutbox(owner) {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || "null");
    return saved?.owner === owner ? saved : null;
  } catch {
    return null;
  }
}
export function saveOutbox(owner, request) {
  localStorage.setItem(
    KEY,
    JSON.stringify({ owner, request, created: Date.now() }),
  );
  localStorage.setItem("workspace.pending", request.id);
}
export function clearOutbox() {
  localStorage.removeItem(KEY);
  localStorage.removeItem("workspace.pending");
}
export function recoveryControls(owner, post, onAccepted) {
  const saved = readOutbox(owner);
  if (!saved) return null;
  const section = document.createElement("section"),
    details = document.createElement("details"),
    summary = document.createElement("summary"),
    body = document.createElement("pre"),
    retry = document.createElement("button"),
    error = document.createElement("p");
  summary.textContent = "Review the exact pending request";
  body.className = "file-preview";
  body.textContent = JSON.stringify(saved.request, null, 2);
  details.append(summary, body);
  retry.type = "button";
  retry.textContent = "Retry this exact request";
  error.className = "error";
  retry.addEventListener("click", async () => {
    retry.disabled = true;
    try {
      await post("tasks", saved.request);
      clearOutbox();
      await onAccepted(saved.request.id);
    } catch (e) {
      error.textContent = e.message;
      retry.disabled = false;
    }
  });
  section.append(details, retry, error);
  return section;
}
