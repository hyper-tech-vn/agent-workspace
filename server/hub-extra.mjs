import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { Files, body, MAX_FILE } from "./files.mjs";
import { join } from "node:path";
export class HubExtra {
  constructor({
    state,
    store,
    primaryOwner,
    owns,
    runners,
    send,
    json,
    notify,
  }) {
    Object.assign(this, {
      store,
      primaryOwner,
      owns,
      runners,
      send,
      json,
      notify,
    });
    this.files = new Files(join(state, "files"), store);
    this.controls = new Map();
  }
  runner(req) {
    const id = req.headers["x-runner-id"],
      saved = typeof id === "string" && this.store.get("runner:" + id),
      token = req.headers.authorization?.replace(/^Bearer /, "");
    if (!saved || !token) return null;
    const digest = createHash("sha256").update(token).digest("hex");
    if (digest !== saved.hash) return null;
    return { id, owner: saved.owner || this.primaryOwner };
  }
  async call(owner, runner, action, args) {
    const target = this.runners.get(runner);
    if (!target || target.owner !== owner)
      throw Error("Selected runner is unavailable");
    if (this.controls.size >= 30) throw Error("Runner control is busy");
    return new Promise((resolve, reject) => {
      const id = randomUUID(),
        timer = setTimeout(() => {
          this.controls.delete(id);
          reject(
            Error(
              "Runner action was not acknowledged. Inspect its state before retrying.",
            ),
          );
        }, 65000);
      this.controls.set(id, { owner, runner, resolve, reject, timer });
      this.send(target.socket, { type: "control", id, action, args });
    });
  }
  async handle(req, res, url, owner) {
    const json = this.json;
    if (url.pathname.startsWith("/runner/")) {
      const runner = this.runner(req);
      if (!runner)
        return (
          json(res, 403, { error: "Runner authentication required" }),
          true
        );
      if (url.pathname === "/runner/control-result" && req.method === "POST") {
        const entry = this.controls.get(url.searchParams.get("id"));
        if (
          !entry ||
          entry.runner !== runner.id ||
          entry.owner !== runner.owner
        )
          return (json(res, 404, { error: "Request expired" }), true);
        const data = JSON.parse((await body(req, 12 * 1024 * 1024)).toString());
        clearTimeout(entry.timer);
        this.controls.delete(url.searchParams.get("id"));
        data.error
          ? entry.reject(Error(data.error))
          : entry.resolve(data.result);
        json(res, 200, { ok: true });
        return true;
      }
      const task = this.store.task(url.searchParams.get("task"));
      if (!task || task.runner !== runner.id || !this.owns(task, runner.owner))
        return (json(res, 404, { error: "Task not found" }), true);
      if (url.pathname === "/runner/file" && req.method === "GET") {
        const id = url.searchParams.get("id");
        if (!task.files?.some((f) => f.id === id))
          return (
            json(res, 404, { error: "File is not assigned to this task" }),
            true
          );
        const file = await this.files.data(runner.owner, id);
        this.file(res, file, false);
        return true;
      }
      if (url.pathname === "/runner/artifact" && req.method === "POST") {
        const file = await this.files.put(
          runner.owner,
          url.searchParams.get("id"),
          url.searchParams.get("name"),
          await body(req),
          task.id,
        );
        json(res, 201, this.files.public(file));
        return true;
      }
      json(res, 404, { error: "Not found" });
      return true;
    }
    if (!owner) return false;
    if (url.pathname === "/api/files" && req.method === "POST") {
      const file = await this.files.put(
        owner,
        url.searchParams.get("id"),
        url.searchParams.get("name"),
        await body(req),
      );
      json(res, 201, this.files.public(file));
      return true;
    }
    if (url.pathname.startsWith("/api/files/") && req.method === "GET") {
      const id = url.pathname.slice("/api/files/".length);
      this.file(
        res,
        await this.files.data(owner, id),
        url.searchParams.get("download") === "1",
      );
      return true;
    }
    if (url.pathname === "/api/control" && req.method === "POST") {
      const data = JSON.parse((await body(req, 200000)).toString());
      if (
        ![
          "usage",
          "profile",
          "workspaces",
          "repository-catalog",
          "repository-context",
          "connections",
          "github-repositories",
          "connect-repository",
          "connection-status",
          "browse",
          "git-status",
          "git-diff",
          "git-plan",
          "git-apply",
          "browser",
        ].includes(data.action)
      )
        throw Error("Unsupported control action");
      const result = await this.call(
        owner,
        data.runner,
        data.action,
        data.args || {},
      );
      json(res, 200, result);
      return true;
    }
    if (url.pathname === "/api/approval" && req.method === "POST") {
      const data = JSON.parse((await body(req, 40000)).toString()),
        approval = this.store.get("approval:" + data.id),
        task = approval && this.store.task(approval.taskId);
      if (!task || !this.owns(task, owner))
        return (json(res, 404, { error: "Approval not found" }), true);
      if (approval.expires < Date.now()) throw Error("Approval expired");
      const decision = {
        allow: data.allow === true,
        ...(data.answers ? { answers: data.answers } : {}),
        ...(data.input ? { input: data.input } : {}),
      };
      if (!this.store.decide("approval:" + data.id, decision))
        throw Error("Approval already answered");
      this.send(this.runners.get(task.runner)?.socket, {
        type: "decision",
        id: data.id,
        decision,
      });
      this.notify();
      json(res, 200, { ok: true });
      return true;
    }
    return false;
  }
  file(res, { meta, body }, download) {
    res.writeHead(200, {
      "Content-Type": meta.mime,
      "Content-Length": body.length,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": `${!download && meta.mime.startsWith("image/") ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
    });
    res.end(body);
  }
}
