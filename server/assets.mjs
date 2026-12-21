import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const names = [
  "index.html",
  "app.js",
  "conversations.js",
  "composer.js",
  "style.css",
  "panels.js",
  "connections.js",
  "settings.js",
  "provider-picker.js",
  "dialog.js",
  "workspace-view.js",
  "usage.js",
  "profile.js",
  "recovery.js",
  "chat-stream.js",
];
export async function loadAssets(directory) {
  const entries = await Promise.all(
    names.map(async (name) => [name, await readFile(join(directory, name))]),
  );
  const hash = createHash("sha256");
  for (const [name, body] of entries)
    hash.update(name).update("\0").update(body).update("\0");
  const revision = hash.digest("hex");
  const prefix = "/assets/" + revision + "/";
  const files = new Map(entries);
  const html = files
    .get("index.html")
    .toString()
    .replaceAll('href="/style.css"', 'href="' + prefix + 'style.css"')
    .replaceAll('src="/app.js"', 'src="' + prefix + 'app.js"');
  return {
    revision,
    get(pathname) {
      if (pathname === "/")
        return { name: "index.html", body: html, immutable: false };
      const immutable = pathname.startsWith(prefix);
      const name = immutable
        ? pathname.slice(prefix.length)
        : pathname.slice(1);
      if (
        name === "index.html" ||
        !files.has(name) ||
        (!immutable && pathname !== "/" + name)
      )
        return null;
      return { name, body: files.get(name), immutable };
    },
  };
}
