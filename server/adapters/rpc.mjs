import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";
export function nativeEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("WORKSPACE_") &&
        !key.startsWith("BRAIN_") &&
        key !== "NODE_ENV",
    ),
  );
}
export class Rpc extends EventEmitter {
  constructor(command, args, cwd, { jsonrpc = false } = {}) {
    super();
    this.pending = new Map();
    this.sequence = 0;
    this.jsonrpc = jsonrpc;
    this.child = spawn(command, args, {
      cwd,
      env: nativeEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.on("data", () => {});
    this.child.stdin.on("error", () => {});
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      if (line.length > 32 * 1024 * 1024) {
        this.close();
        return;
      }
      try {
        const row = JSON.parse(line);
        if (row.method) {
          if (row.id !== undefined) this.emit("request", row);
          else this.emit("notification", row);
        } else if (row.id !== undefined) {
          const p = this.pending.get(row.id);
          if (p) {
            this.pending.delete(row.id);
            clearTimeout(p.timer);
            row.error
              ? p.reject(
                  Object.assign(
                    Error(row.error.message || "Native request failed"),
                    { code: row.error.code, data: row.error.data },
                  ),
                )
              : p.resolve(row.result);
          }
        }
      } catch {}
    });
    const fail = () => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(
          Error(
            "Native process disconnected; inspect the checkpoint before continuing",
          ),
        );
      }
      this.pending.clear();
      this.emit("closed");
    };
    this.child.once("error", fail);
    this.child.once("close", fail);
  }
  send(row) {
    if (this.jsonrpc) row = { jsonrpc: "2.0", ...row };
    this.child.stdin.write(JSON.stringify(row) + "\n");
  }
  call(method, params = {}, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence,
        timer = timeout
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(Error("Native request timed out: " + method));
            }, timeout)
          : null;
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }
  notify(method, params) {
    this.send({ method, params });
  }
  respond(id, result) {
    this.send({ id, result });
  }
  reject(id, message) {
    this.send({ id, error: { code: -32601, message } });
  }
  close() {
    this.child.kill("SIGTERM");
    const t = setTimeout(() => this.child.kill("SIGKILL"), 3000);
    t.unref();
  }
}
