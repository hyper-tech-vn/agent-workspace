import { createDialog } from "./dialog.js";
const marks = { codex: ">_", claude: "✳︎", antigravity: "✦" };
export function openProviderPicker({
  providers,
  current,
  inventory,
  onSelect,
  importing,
  retryCurrent,
}) {
  const { dialog, body } = createDialog("Continue with a provider", {
    className: "provider-picker",
    closeLabel: "Close provider picker",
  });
  const note = document.createElement("p");
  note.className = "muted";
  note.textContent =
    importing
      ? "Select a provider to import this conversation into its native session."
      : "Select a provider for this new conversation.";
  const choices = document.createElement("div");
  choices.className = "provider-choices";
  for (const provider of providers) {
    const choice = document.createElement("button");
    choice.type = "button";
    choice.className = "provider-choice";
    choice.dataset.provider = provider.id;
    choice.setAttribute("aria-pressed", String(provider.id === current));
    choice.disabled = importing && provider.id === current && !retryCurrent;
    const mark = document.createElement("span");
    mark.className = "provider-choice-mark";
    mark.textContent = marks[provider.id] || "◈";
    mark.setAttribute("aria-hidden", "true");
    const copy = document.createElement("span");
    const name = document.createElement("strong");
    name.textContent = provider.name;
    const status = document.createElement("small");
    const account = inventory?.providers?.[provider.id]?.account;
    status.textContent =
      provider.id === current
        ? retryCurrent ? "Retry context import" : "Selected"
        : account?.status === "signed-in"
          ? "Signed in"
          : "Check native account";
    copy.append(name, status);
    choice.append(mark, copy);
    choice.onclick = () => {
      dialog.dataset.skipFocusRestore = "true";
      dialog.close();
      onSelect(provider.id);
    };
    choices.append(choice);
  }
  body.append(note, choices);
}
