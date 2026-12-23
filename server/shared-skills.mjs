import { homedir } from "node:os";
import { join, resolve, relative, isAbsolute } from "node:path";
import { readdir, realpath, stat, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { parse } from "yaml";
/** Read only SKILL.md under explicit roots. No copies or provider config rewrites. */
export async function sharedSkills(cwd, roots = [join(homedir(), ".agents", "skills")]) {
  const items = [],
    seen = new Set();
  let errors = 0,
    truncated = false;
  const userRoots = process.env.CODEX_HOME ? [join(process.env.CODEX_HOME, "skills")] : [];
  for (const root of [join(cwd, ".agents", "skills"), ...roots.slice(0, 12), ...userRoots]) {
    let base, entries;
    try {
      base = await realpath(resolve(cwd, root));
      entries = await readdir(base, { withFileTypes: true });
    } catch (e) {
      if (e.code !== "ENOENT") errors++;
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (items.length >= 160) {
        truncated = true;
        break;
      }
      try {
        const path = await realpath(join(base, entry.name, "SKILL.md")),
          rel = relative(base, path);
        if (rel.startsWith("..") || isAbsolute(rel))
          throw Error("Outside root");
        const size = await stat(path);
        if (!size.isFile() || size.size > 32000) throw Error("Skill size");
        const body = await readFile(path, "utf8"),
          match = body.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
        const data = match ? parse(match[1]) : null;
        if (
          !data ||
          typeof data.name !== "string" ||
          !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(data.name) ||
          typeof data.description !== "string" ||
          data.description.length > 1024
        )
          throw Error("Metadata");
        if (seen.has(data.name)) continue;
        seen.add(data.name);
        items.push({
          name: data.name,
          description: data.description,
          path,
          hash: createHash("sha256").update(body).digest("hex"),
          source: "Shared skill files",
        });
      } catch {
        errors++;
      }
    }
  }
  return { items, errors, truncated };
}
