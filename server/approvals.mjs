import { randomUUID } from "node:crypto";
export class ApprovalQueue {
  constructor(store, taskId, emit, signal) {
    Object.assign(this, { store, taskId, emit, signal });
  }
  async ask(request) {
    const id = randomUUID(),
      entry = {
        id,
        taskId: this.taskId,
        status: "pending",
        created: Date.now(),
        expires: Date.now() + 86400000,
        ...request,
      };
    this.store.set("approval:" + id, entry);
    this.emit({ type: "approval", ...entry });
    this.emit({ type: "status", status: "waiting-approval" });
    try {
      return await new Promise((resolve, reject) => {
        const check = () => {
          const row = this.store.get("approval:" + id);
          if (
            this.signal?.aborted ||
            this.store.get("cancel:" + this.taskId)?.requested ||
            Date.now() > entry.expires
          ) {
            clearInterval(timer);
            reject(Error("Approval cancelled or expired"));
          } else if (row?.status === "answered") {
            clearInterval(timer);
            this.store.set("approval:" + id, { ...row, status: "consumed" });
            resolve(row.decision);
          }
        };
        const timer = setInterval(check, 250);
        check();
      });
    } finally {
      const row = this.store.get("approval:" + id);
      if (row?.status === "pending")
        this.store.set("approval:" + id, { ...row, status: "expired" });
      this.emit({ type: "approval-resolved", id });
      if (!this.signal?.aborted && !this.store.get("cancel:" + this.taskId)?.requested)
        this.emit({ type: "status", status: "running" });
    }
  }
}
