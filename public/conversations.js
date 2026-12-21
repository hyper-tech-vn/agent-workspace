const clean = (value) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
const generic =
  /^(codex|sol|claude(?: code)?|antigravity|conversation|new conversation)$/i;
export function conversationTitle(root, latest = root) {
  for (const value of [
    root.displayTitle,
    latest.displayTitle,
    root.prompt,
    latest.prompt,
  ]) {
    const text = clean(value);
    if (text && !generic.test(text)) return text.slice(0, 100);
  }
  return "Untitled conversation";
}
export function conversations(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const groups = new Map();
  for (const task of [...tasks].sort((a, b) => b.created - a.created)) {
    let root = task;
    const visited = new Set([task.id]);
    while (
      root.previous &&
      byId.has(root.previous) &&
      !visited.has(root.previous)
    ) {
      root = byId.get(root.previous);
      visited.add(root.id);
    }
    if (!groups.has(root.id))
      groups.set(root.id, { task, root, ids: new Set() });
    groups.get(root.id).ids.add(task.id);
  }
  return [...groups.values()];
}
