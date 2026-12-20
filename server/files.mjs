import {
  mkdir,
  readFile,
  writeFile,
  link,
  rename,
  unlink,
  open,
  realpath,
  readlink,
} from "node:fs/promises";
import { join, resolve, relative, isAbsolute, basename } from "node:path";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { inside, visiblePath } from "./projects.mjs";
export const MAX_FILE = 20 * 1024 * 1024;
export function mediaType(data) {
  if (
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (data[0] === 255 && data[1] === 216 && data[2] === 255)
    return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString()))
    return "image/gif";
  if (
    data.subarray(0, 4).toString() === "RIFF" &&
    data.subarray(8, 12).toString() === "WEBP"
  )
    return "image/webp";
  return "application/octet-stream";
}
export async function body(req, max = MAX_FILE) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw Error("File exceeds its size limit");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
export class Files {
  constructor(root, store) {
    this.root = resolve(root);
    this.store = store;
  }
  async put(owner, id, name, data, taskId = null) {
    if (
      !/^[0-9a-f-]{36}$/.test(id) ||
      !owner ||
      !Buffer.isBuffer(data) ||
      data.length > MAX_FILE
    )
      throw Error("Invalid file");
    name =
      basename(String(name))
        .replace(/[\x00-\x1f\x7f]/g, "")
        .slice(0, 180) || "file";
    if (!visiblePath(name))
      throw Error("Private credential files are not accepted as attachments");
    const sha256 = createHash("sha256").update(data).digest("hex"),
      old = this.store.get("file:" + id);
    if (old) {
      if (old.owner !== owner || old.sha256 !== sha256 || old.name !== name)
        throw Error("File ID belongs to different content");
      return old;
    }
    const reservationKey = "file-reservation:" + id;
    const reserved = this.store.get(reservationKey);
    if (
      reserved &&
      (reserved.owner !== owner ||
        reserved.sha256 !== sha256 ||
        reserved.name !== name)
    )
      throw Error("File ID belongs to different content");
    const all = [
      ...this.store.entries("file"),
      ...this.store.entries("file-reservation"),
    ].map((r) => r.value);
    const owned = [
      ...new Map(
        all.filter((f) => f.owner === owner).map((f) => [f.id, f]),
      ).values(),
    ];
    if (
      (!reserved && owned.length >= 500) ||
      owned.reduce((n, f) => n + f.size, 0) + (reserved ? 0 : data.length) >
        1024 ** 3
    )
      throw Error("Workspace file quota reached");
    const file = reserved || {
      id,
      owner,
      name,
      mime: mediaType(data),
      size: data.length,
      sha256,
      taskId,
      created: Date.now(),
    };
    if (!reserved && !this.store.claim(reservationKey, file))
      throw Error(
        "File upload was reserved by another request; retry the same content",
      );
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const tmp = join(this.root, id + "." + randomUUID() + ".tmp");
    try {
      await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
      try {
        await link(tmp, join(this.root, id));
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const existing = await readFile(join(this.root, id));
        if (createHash("sha256").update(existing).digest("hex") !== sha256)
          throw Error("Stored upload differs; preserve it for review");
      }
    } finally {
      await unlink(tmp).catch(() => {});
    }
    this.store.set("file:" + id, file);
    return file;
  }
  get(owner, id) {
    const f = this.store.get("file:" + id);
    if (!f || f.owner !== owner) throw Error("File not found");
    return f;
  }
  async data(owner, id) {
    const meta = this.get(owner, id);
    return { meta, body: await readFile(join(this.root, id)) };
  }
  public(file) {
    const { owner, taskId, ...safe } = file;
    return safe;
  }
}
export async function artifactBytes(cwd, path) {
  const file = await inside(cwd, path),
    rel = relative(await realpath(cwd), file);
  if (!visiblePath(rel)) throw Error("Private files cannot be published");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE)
      throw Error("Artifact exceeds size limit");
    const actual =
      process.platform === "linux"
        ? await readlink("/proc/self/fd/" + handle.fd)
        : await realpath(file);
    const base = await realpath(cwd),
      actualRel = relative(base, actual);
    if (
      actualRel.startsWith("..") ||
      isAbsolute(actualRel) ||
      !visiblePath(actualRel)
    )
      throw Error("Artifact changed or escaped its workspace");
    const data = await handle.readFile();
    if (data.length > MAX_FILE) throw Error("Artifact exceeds size limit");
    return { name: basename(file), data };
  } finally {
    await handle.close();
  }
}

export function attachmentReference(meta, taskId) {
  if (!/^[0-9a-f-]{36}$/.test(meta.id) || typeof meta.mime !== "string")
    throw Error("Invalid assigned attachment reference");
  const suffix =
    {
      "image/png": ".png",
      "image/jpeg": ".jpg",
      "image/webp": ".webp",
      "image/gif": ".gif",
    }[meta.mime] || ".bin";
  return {
    id: meta.id,
    name: meta.name,
    mime: meta.mime,
    size: meta.size,
    sha256: meta.sha256,
    taskId,
    path: join(".brain", "uploads", meta.id + suffix),
  };
}
export async function inputFile(store, assignedTask, meta, cwd) {
  const identity = store.get("identity"),
    binding = store.get("binding"),
    token = binding && store.get("hub:" + binding.hub)?.token;
  if (!token) throw Error("Runner is not paired");
  const reference = attachmentReference(meta, assignedTask.id),
    url = new URL("/runner/file", binding.hub);
  url.searchParams.set("task", assignedTask.id);
  url.searchParams.set("id", meta.id);
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + token, "X-Runner-ID": identity.id },
    signal: AbortSignal.timeout(900000),
  });
  if (!response.ok) throw Error("Assigned attachment is unavailable");
  const chunks = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > MAX_FILE) throw Error("Attachment exceeds size limit");
    chunks.push(part);
  }
  const data = Buffer.concat(chunks);
  if (createHash("sha256").update(data).digest("hex") !== meta.sha256)
    throw Error("Attachment integrity check failed");
  const base = await realpath(cwd),
    scratch = join(base, ".brain");
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  if ((await realpath(scratch)) !== scratch)
    throw Error("Private input storage cannot be aliased");
  const folder = join(scratch, "uploads");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if ((await realpath(folder)) !== folder)
    throw Error("Private input storage cannot be aliased");
  const target = join(base, reference.path),
    tmp = join(folder, meta.id + "." + randomUUID() + ".tmp");
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
    await rename(tmp, target);
  } finally {
    await unlink(tmp).catch(() => {});
  }
  return { path: target, data };
}
