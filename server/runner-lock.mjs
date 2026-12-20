import {
  openSync,
  writeFileSync,
  readFileSync,
  closeSync,
  unlinkSync,
  lstatSync,
  constants,
} from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";

/** A second process must never mark another live runner's tasks interrupted. */
export function acquireRunnerLock(directory) {
  const path = join(directory, "runner.lock"),
    nonce = randomUUID();
  let fd;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fd = openSync(
        path,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          (constants.O_NOFOLLOW || 0),
        0o600,
      );
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const recoveryPath = path + ".recovery";
      let recovery;
      try {
        recovery = openSync(recoveryPath, "wx", 0o600);
      } catch {
        throw Error(
          "Runner recovery is already locked; inspect locally before retrying",
        );
      }
      try {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.size > 1024)
          throw Error("Invalid runner lock; inspect it locally");
        const oldText = readFileSync(path, "utf8"),
          old = JSON.parse(oldText);
        if (
          old.host !== hostname() ||
          !Number.isInteger(old.pid) ||
          old.pid <= 1
        )
          throw Error("Runner lock needs local inspection");
        try {
          process.kill(old.pid, 0);
          throw Error("A runner already owns this state directory");
        } catch (e) {
          if (e.code !== "ESRCH") throw e;
        }
        if (readFileSync(path, "utf8") !== oldText)
          throw Error("Runner lock changed; try again");
        unlinkSync(path);
      } finally {
        closeSync(recovery);
        unlinkSync(recoveryPath);
      }
    }
  }
  if (fd === undefined) throw Error("Cannot acquire runner lock");
  writeFileSync(
    fd,
    JSON.stringify({ pid: process.pid, host: hostname(), nonce }),
  );
  let released = false;
  return () => {
    if (released) return;
    released = true;
    closeSync(fd);
    try {
      if (JSON.parse(readFileSync(path, "utf8")).nonce === nonce)
        unlinkSync(path);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  };
}
