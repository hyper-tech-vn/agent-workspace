// Shared dialog surface for settings, workspaces, browser controls and pickers.
export function createDialog(title, { className = "", closeLabel } = {}) {
  const dialog = document.createElement("dialog");
  dialog.className = "panel-dialog brain-dialog " + className;
  dialog.setAttribute("aria-label", title);
  const header = document.createElement("header");
  const heading = document.createElement("h2");
  heading.textContent = title;
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "Close";
  if (closeLabel) close.setAttribute("aria-label", closeLabel);
  close.onclick = () => dialog.close();
  header.append(heading, close);
  const body = document.createElement("section");
  body.className = "panel-body";
  dialog.append(header, body);
  const previous = document.activeElement;
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (dialog.dataset.skipFocusRestore === "true") return;
    const target =
      !previous?.isConnected ||
      previous?.closest?.('.sidebar[aria-hidden="true"]')
        ? document.querySelector("main .sidebar-toggle")
        : previous;
    if (target?.isConnected) target.focus({ preventScroll: true });
  });
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (
      event.clientX < r.left ||
      event.clientX > r.right ||
      event.clientY < r.top ||
      event.clientY > r.bottom
    )
      dialog.close();
  });
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, body, header };
}
