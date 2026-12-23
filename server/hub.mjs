import {
  editableMode,
  permissionModes,
  defaultPermissionMode,
} from "./permissions.mjs";
import {
  policyKey,
  savedPolicy,
  routingPolicy,
  continueAfterQuota,
} from "./provider-routing.mjs";
import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import {
  randomBytes,
  randomUUID,
  createHash,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { publicInventory } from "./provider-profile.mjs";
import { loadAssets } from "./assets.mjs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./store.mjs";
import { HubExtra } from "./hub-extra.mjs";
import { OidcLogin } from "./oidc-login.mjs";
import { auditApiResponse, auditSession } from "./session-audit.mjs";
import { deploymentRequested } from "./deployment-intent.mjs";

process.umask(0o077);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const assets = await loadAssets(join(root, "public"));
const port = Number(process.env.WORKSPACE_PORT || 4400),
  host = process.env.WORKSPACE_HOST || "127.0.0.1";
const origin = new URL(
  process.env.WORKSPACE_ORIGIN || `http://127.0.0.1:${port}`,
);
if (
  !["127.0.0.1", "localhost", "::1"].includes(host) &&
  origin.protocol !== "https:"
)
  throw Error("Remote hubs require an HTTPS origin");
const stateDirectory = resolve(
  process.env.WORKSPACE_STATE || join(root, ".state", "hub"),
);
const store = new Store(
  join(
    resolve(process.env.WORKSPACE_STATE || join(root, ".state", "hub")),
    "hub.sqlite",
  ),
);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const ownerLogin =
  process.env.WORKSPACE_AUTH === "oidc"
    ? new OidcLogin(process.env, store)
    : null;
if (process.env.NODE_ENV === "production" && !ownerLogin)
  throw Error("Production requires configured OIDC owner authentication");
const primaryOwner = ownerLogin?.owner || "local-owner";
const owns = (task, owner) =>
  Boolean(task && (task.owner || primaryOwner) === owner);
const sessionScope =
  "v2:" + (ownerLogin?.scope || hash(origin.origin + ":password"));
store.expireLegacySessions();
const sessionLifetimeSeconds = 86400;
const sessionCookie =
  origin.protocol === "https:"
    ? "__Host-workspace_session"
    : "workspace_session";
const appName = (process.env.WORKSPACE_NAME || "Agent Workspace").slice(0, 80);
const archiveUrl = process.env.WORKSPACE_ARCHIVE_URL || "";
if (archiveUrl) {
  const archive = new URL(archiveUrl);
  if (archive.protocol !== "https:" || archive.username || archive.password)
    throw Error("Invalid archive URL");
}
if (!ownerLogin && !store.get("password")) {
  const password =
      process.env.WORKSPACE_PASSWORD || randomBytes(18).toString("base64url"),
    salt = randomBytes(16).toString("hex");
  store.set("password", {
    salt,
    digest: scryptSync(password, salt, 32).toString("hex"),
  });
  if (!process.env.WORKSPACE_PASSWORD)
    console.log(`First login password (save locally): ${password}`);
}
const runners = new Map(),
  pending = new Map(),
  clients = new Map(),
  attempts = new Map();
const send = (ws, value) => {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
};
const json = (res, status, value) => {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(value));
};
function session(req) {
  const token = (req.headers.cookie || "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(sessionCookie + "="))
    ?.slice(sessionCookie.length + 1);
  if (!token) return null;
  const key = "session:" + hash(token);
  const entry = store.get(key);
  if (
    typeof entry?.auditId !== "string" ||
    entry.expires <= Date.now() ||
    entry.scope !== sessionScope ||
    (ownerLogin && !ownerLogin.owners.has(entry.owner))
  )
    return null;
  return { ...entry, key };
}
function issueSession(res, owner = primaryOwner) {
  const token = randomBytes(32).toString("base64url");
  const auditId = randomUUID();
  store.set("session:" + hash(token), {
    expires: Date.now() + sessionLifetimeSeconds * 1000,
    scope: sessionScope,
    owner,
    auditId,
  });
  res.setHeader(
    "Set-Cookie",
    `${sessionCookie}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetimeSeconds}${origin.protocol === "https:" ? "; Secure" : ""}`,
  );
  auditSession("login", auditId);
}
function notify() {
  for (const res of clients.keys())
    if (res.writableLength > 1024 * 1024) res.destroy();
    else res.write("data: update\n\n");
}
async function input(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 200000) throw Error("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || "{}");
}
function limit(key, max = 10) {
  const now = Date.now();
  let row = attempts.get(key);
  if (!row || row.until < now) {
    row = { count: 0, until: now + 60000 };
    attempts.set(key, row);
  }
  return ++row.count <= max;
}
const preLaunchRejections = new Set([
  "Runner job quota reached",
  "Prior run must stop; uncertain work requires explicit checkpoint recovery",
]);
function dispatch(task) {
  const runner = runners.get(task.runner);
  if (!runner) return;
  // Rebuild history only for turns rejected before the runner recorded them.
  const rejectedTurns = [];
  for (let prior = store.task(task.previous); prior; prior = store.task(prior.previous)) {
    if (prior.status !== "failed" || prior.nativeId || prior.runner !== task.runner || !owns(prior, runner.owner))
      break;
    const events = store.taskEvents(prior.id);
    if (events.length !== 1 || events[0].event.type !== "error" ||
        !preLaunchRejections.has(events[0].event.text)) break;
    rejectedTurns.unshift(prior);
  }
  send(runner.socket, { type: "task", task, rejectedTurns });
}
const extra = new HubExtra({
  state: stateDirectory,
  store,
  primaryOwner,
  owns,
  runners,
  send,
  json,
  notify,
});
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", origin);
    if (
      req.headers.host !== origin.host ||
      (req.headers.origin && req.headers.origin !== origin.origin)
    )
      return json(res, 403, { error: "Origin denied" });
    const currentSession = session(req);
    const actor = currentSession?.owner ?? null;
    if (currentSession && url.pathname.startsWith("/api/"))
      auditApiResponse(req, res, url.pathname, currentSession.auditId);
    if (
      url.pathname.startsWith("/runner/") &&
      (await extra.handle(req, res, url, null))
    )
      return;
    if (url.pathname === "/api/session" && req.method === "GET")
      return json(res, 200, {
        authenticated: Boolean(actor),
        loginMethod: ownerLogin ? "oidc" : "password",
        name: appName,
        archiveUrl,
        owner: actor,
        accountLabel: actor
          ? ownerLogin?.owners.get(actor) ||
            (ownerLogin ? actor : "Local owner")
          : null,
      });
    if (url.pathname === "/auth/login" && req.method === "GET" && ownerLogin) {
      if (!limit("oidc:" + req.socket.remoteAddress))
        return json(res, 429, { error: "Try again in one minute" });
      const flow = await ownerLogin.start();
      res.writeHead(302, {
        Location: flow.location,
        "Set-Cookie": flow.cookie,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end();
      return;
    }
    if (
      url.pathname === "/auth/callback" &&
      req.method === "GET" &&
      ownerLogin
    ) {
      try {
        const identity = await ownerLogin.finish(url, req.headers.cookie || "");
        issueSession(res, identity.sub);
        const retained = res.getHeader("Set-Cookie");
        res.writeHead(303, {
          Location: "/",
          "Set-Cookie": [retained, ownerLogin.clearCookie()],
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        });
        res.end();
      } catch {
        res.setHeader("Set-Cookie", ownerLogin.clearCookie());
        json(res, 401, {
          error:
            "Sign-in was denied or expired. Only the configured owner may access this workspace.",
        });
      }
      return;
    }
    if (url.pathname === "/api/login" && req.method === "POST") {
      if (ownerLogin) return json(res, 403, { error: "Use owner SSO sign-in" });
      if (!limit("login:" + req.socket.remoteAddress))
        return json(res, 429, { error: "Try again in one minute" });
      const { password } = await input(req),
        saved = store.get("password");
      if (
        typeof password !== "string" ||
        password.length > 1000 ||
        !timingSafeEqual(
          scryptSync(password, saved.salt, 32),
          Buffer.from(saved.digest, "hex"),
        )
      )
        return json(res, 401, { error: "Invalid password" });
      issueSession(res);
      return json(res, 200, { ok: true });
    }
    if (url.pathname.startsWith("/api/") && !actor)
      return json(res, 401, {
        error: "Sign in to your workspace",
        loginMethod: ownerLogin ? "oidc" : "password",
      });
    if (await extra.handle(req, res, url, actor)) return;
    if (url.pathname === "/api/provider-settings") {
      const data = req.method === "POST" ? await input(req) : null;
      const id = data?.runner || url.searchParams.get("runner");
      const known = (store.get("runners") || []).find(
        (r) => r.id === id && (r.owner || primaryOwner) === actor,
      );
      if (!known) return json(res, 404, { error: "Runner not found" });
      if (req.method === "POST") {
        try {
          store.set(policyKey(actor, id), routingPolicy(data.policy));
        } catch (e) {
          return json(res, 400, { error: e.message });
        }
        notify();
      } else if (req.method !== "GET")
        return json(res, 405, { error: "Method not allowed" });
      return json(res, 200, { policy: savedPolicy(store, actor, id) });
    }
    if (url.pathname === "/api/logout" && req.method === "POST") {
      store.take(currentSession.key);
      auditSession("logout", currentSession.auditId);
      for (const [stream, key] of clients)
        if (key === currentSession.key) stream.end();
      res.setHeader(
        "Set-Cookie",
        `${sessionCookie}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${origin.protocol === "https:" ? "; Secure" : ""}`,
      );
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/state")
      return json(res, 200, {
        owner: actor,
        accountLabel: actor
          ? ownerLogin?.owners.get(actor) ||
            (ownerLogin ? actor : "Local owner")
          : null,
        runners: [...(store.get("runners") || [])]
          .filter((r) => (r.owner || primaryOwner) === actor)
          .map((r) => ({
            ...r,
            online: runners.has(r.id),
            routing: savedPolicy(store, actor, r.id),
          })),
        tasks: store.tasks().filter((t) => owns(t, actor)),
      });
    if (url.pathname === "/api/pair" && req.method === "POST") {
      if (!limit("pair:" + req.socket.remoteAddress))
        return json(res, 429, { error: "Try again in one minute" });
      const { code } = await input(req),
        entry = pending.get(String(code).trim().toUpperCase());
      if (
        !entry ||
        entry.until < Date.now() ||
        entry.socket.readyState !== WebSocket.OPEN
      )
        return json(res, 400, { error: "Code expired or not found" });
      pending.delete(code.trim().toUpperCase());
      const token = randomBytes(32).toString("base64url");
      const registered = (store.get("runners") || []).find(
        (r) => r.id === entry.id,
      );
      if (registered && (registered.owner || primaryOwner) !== actor)
        return json(res, 409, { error: "Runner belongs to another owner" });
      const other = (store.get("runners") || []).find(
        (r) =>
          r.isolationDomain &&
          r.isolationDomain === entry.isolationDomain &&
          (r.owner || primaryOwner) !== actor,
      );
      if (other)
        return json(res, 409, {
          error: "Use a separate Unix user and native profile for each owner",
        });
      entry.owner = actor;
      store.set("runner:" + entry.id, { hash: hash(token), owner: actor });
      accept(entry, token);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/runner/revoke" && req.method === "POST") {
      const { id } = await input(req);
      if ((store.get("runner:" + id)?.owner || primaryOwner) !== actor)
        return json(res, 404, { error: "Runner not found" });
      store.set("runner:" + id, null);
      const entry = runners.get(id);
      if (entry) {
        entry.socket.paired = false;
        entry.socket.close();
      }
      runners.delete(id);
      notify();
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/tasks" && req.method === "POST") {
      const data = await input(req);
      const contextImport = data.contextImport === true;
      const importSource = contextImport ? store.task(data.previous) : null;
      if (contextImport) {
        if (!owns(importSource, actor))
          return json(res, 404, { error: "Conversation not found" });
        Object.assign(data, {
          runner: importSource.runner,
          project: importSource.project,
          mode: importSource.mode,
          recover: importSource.status === "uncertain",
          prompt: "Import conversation context",
          deploy: false,
          files: [],
        });
      }
      data.mode ??= defaultPermissionMode;
      if (
        !/^[0-9a-f-]{36}$/i.test(data.id) ||
        typeof data.prompt !== "string" ||
        !data.prompt.trim() ||
        data.prompt.length > 100000 ||
        !permissionModes.includes(data.mode)
      )
        return json(res, 400, { error: "Invalid task" });
      const runner = runners.get(data.runner);
      if (
        !runner ||
        runner.owner !== actor ||
        !runner.providers.some((p) => p.id === data.provider && (!contextImport || p.contextImport === true))
      )
        return json(res, 409, { error: "Selected provider is not connected" });
      const old = store.task(data.id);
      if (old) {
        if (!owns(old, actor))
          return json(res, 409, { error: "Task ID unavailable" });
        if (
          Boolean(old.contextImport) !== contextImport ||
          old.prompt !== data.prompt ||
          old.provider !== data.provider ||
          old.runner !== data.runner ||
          old.mode !== data.mode ||
          Boolean(old.autoDeploy ?? old.deploy) !== (data.deploy === true) ||
          (old.previous || null) !== (data.previous || null) ||
          (old.project || null) !== (data.project || null) ||
          JSON.stringify((old.files || []).map((f) => f.id)) !==
            JSON.stringify(
              Array.isArray(data.files) ? data.files.slice(0, 10) : [],
            )
        )
          return json(res, 409, {
            error: "Task ID already belongs to another request",
          });
        return json(res, 200, old);
      }
      if (data.previous) {
        const previous = store.task(data.previous);
        if (
          !previous ||
          !owns(previous, actor) ||
          previous.runner !== data.runner ||
          ![
            "completed",
            "failed",
            "cancelled",
            ...(data.recover ? ["uncertain"] : []),
          ].includes(previous.status)
        )
          return json(res, 409, {
            error:
              "Wait for the current run to stop; continuation keeps its runner",
          });
      }
      const previous = data.previous ? store.task(data.previous) : null;
      if (contextImport && previous.provider === data.provider &&
          !(previous.contextImport && previous.status !== "completed"))
        return json(res, 409, { error: "This provider already owns the conversation" });
      const project = previous?.project || data.project || null;
      if (project && !runner.projects?.some((p) => p.id === project))
        return json(res, 400, { error: "Select a configured repository" });
      if (previous && data.project && data.project !== previous.project)
        return json(res, 409, { error: "A conversation keeps its repository" });
      if (
        deploymentRequested({ ...data, contextImport }) &&
        (!runner.projects?.some((p) => p.id === project && p.deploy) ||
          !editableMode(data.mode))
      )
        return json(res, 400, {
          error:
            "Deploy requires an editable repository with a trusted deployment profile",
        });
      const files = Array.isArray(data.files)
        ? data.files
            .slice(0, 10)
            .map((id) => extra.files.public(extra.files.get(actor, id)))
        : [];
      const task = {
        id: data.id,
        owner: actor,
        ...(contextImport ? { contextImport: true } : {}),
        project,
        deploy: deploymentRequested({ ...data, contextImport }),
        autoDeploy: data.deploy === true,
        recover: data.recover === true,
        files,
        prompt: data.prompt,
        provider: data.provider,
        runner: data.runner,
        mode: data.mode,
        model:
          typeof data.model === "string" && data.model.trim()
            ? data.model.slice(0, 100)
            : savedPolicy(store, actor, data.runner).models[data.provider],
        previous: data.previous || null,
        routing: savedPolicy(store, actor, data.runner),
      };
      try {
        store.add(task);
      } catch (error) {
        return json(res, 409, { error: error.message });
      }
      dispatch(task);
      notify();
      return json(res, 202, store.task(task.id));
    }
    if (url.pathname === "/api/task-events") {
      const task = store.task(url.searchParams.get("id"));
      if (!owns(task, actor))
        return json(res, 404, { error: "Task not found" });
      const before = Number(url.searchParams.get("before"));
      if (!Number.isSafeInteger(before) || before <= 0)
        return json(res, 400, { error: "Invalid event cursor" });
      const events = store.earlierEvents(task.id, before);
      return json(res, 200, { events, before: events[0]?.seq || null });
    }
    if (url.pathname === "/api/task") {
      const task = store.task(url.searchParams.get("id")),
        history = [];
      if (task && !owns(task, actor))
        return json(res, 404, { error: "Task not found" });
      let current = task;
      const seen = new Set();
      while (current && !seen.has(current.id) && history.length < 200) {
        seen.add(current.id);
        history.unshift({
          task: current,
          events: store.taskEvents(current.id),
          eventsTruncated: store.taskEventCount(current.id) > 10000,
        });
        current = current.previous ? store.task(current.previous) : null;
      }
      return json(res, 200, {
        task,
        head: task ? store.head(task.conversationId || task.id) : null,
        events: task ? store.taskEvents(task.id) : [],
        history,
        approvals: store
          .entries("approval")
          .map((r) => r.value)
          .filter((a) => a.taskId === task?.id && a.status === "pending"),
        checkpoint: task
          ? store.get("checkpoint:" + task.conversationId)
          : null,
      });
    }
    if (url.pathname === "/api/native-follow-up" && req.method === "POST") {
      const {
        id,
        requestId,
        prompt,
        queuedSubmissionId,
        action = "add",
        offset,
      } = await input(req);
      const task = store.task(id);
      if (!owns(task, actor))
        return json(res, 404, { error: "Task not found" });
      if (
        !/^[0-9a-f-]{36}$/i.test(requestId) ||
        !["add", "edit", "remove", "move", "steer"].includes(action) ||
        (["add", "edit"].includes(action) &&
          (typeof prompt !== "string" ||
            !prompt.trim() ||
            prompt.length > 100000)) ||
        (action !== "add" &&
          (typeof queuedSubmissionId !== "string" ||
            !queuedSubmissionId ||
            queuedSubmissionId.length > 200)) ||
        (action === "move" && ![-1, 1].includes(offset))
      )
        return json(res, 400, { error: "Invalid follow-up" });
      if (
        !["codex", "claude"].includes(task.provider) ||
        !task.nativeQueue ||
        (action === "steer" && task.nativeQueueSteer !== true) ||
        (action !== "add" && task.provider !== "codex") ||
        !["running", "waiting-approval"].includes(task.status)
      )
        return json(res, 409, {
          error: "Native queue is unavailable for this turn",
        });
      try {
        const receipt = await extra.call(
          actor,
          task.runner,
          "native-follow-up",
          { id, requestId, prompt, action, queuedSubmissionId, offset },
        );
        return json(res, 200, receipt);
      } catch (error) {
        return json(res, 409, { error: error.message });
      }
    }
    if (url.pathname === "/api/stop" && req.method === "POST") {
      const { id } = await input(req),
        task = store.task(id);
      if (owns(task, actor))
        send(runners.get(task.runner)?.socket, { type: "stop", id });
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      });
      res.write("data: update\n\n");
      clients.set(res, currentSession.key);
      const expiry = setTimeout(
        () => res.end(),
        Math.max(0, currentSession.expires - Date.now()),
      );
      const timer = setInterval(() => res.write(": ping\n\n"), 15000);
      res.once("close", () => {
        clients.delete(res);
        clearTimeout(expiry);
        clearInterval(timer);
      });
      return;
    }
    const asset = assets.get(url.pathname);
    if (!asset) return json(res, 404, { error: "Not found" });
    const { name, body, immutable } = asset;
    res.writeHead(200, {
      "Content-Type": name.endsWith(".css")
        ? "text/css"
        : name.endsWith(".js")
          ? "text/javascript"
          : "text/html",
      "Cache-Control": immutable
        ? "public, max-age=31536000, immutable"
        : "no-store",
      "Content-Security-Policy":
        "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
  } catch {
    if (!res.headersSent) json(res, 400, { error: "Request failed" });
    else res.destroy();
  }
});
function accept(entry, token) {
  const old = runners.get(entry.id);
  if (old && old.socket !== entry.socket) old.socket.close();
  entry.socket.runner = entry;
  entry.socket.paired = true;
  runners.set(entry.id, entry);
  const known = (store.get("runners") || []).filter((r) => r.id !== entry.id);
  known.push({
    id: entry.id,
    name: entry.name,
    providers: entry.providers,
    inventory: publicInventory(entry.inventory),
    owner: entry.owner,
    projects: entry.projects || [],
    browser: entry.browser,
    isolationDomain: entry.isolationDomain,
  });
  store.set("runners", known);
  const after = store.get("after:" + entry.id) || 0;
  send(entry.socket, { type: "paired", ...(token ? { token } : {}), after });
  for (const row of store.entries("approval")) {
    const a = row.value,
      task = store.task(a.taskId);
    if (a.status === "answered" && task?.runner === entry.id)
      send(entry.socket, { type: "decision", id: a.id, decision: a.decision });
  }
  for (const task of store.tasks())
    if (
      task.runner === entry.id &&
      ["queued", "running", "waiting-approval"].includes(task.status)
    )
      dispatch(task);
  notify();
}
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 2 * 1024 * 1024,
});
server.on("upgrade", (req, socket, head) => {
  if (
    req.url !== "/runner" ||
    req.headers.origin ||
    req.headers.host !== origin.host
  ) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});
wss.on("connection", (socket, req) => {
  const timeout = setTimeout(() => {
    if (!socket.paired) socket.close();
  }, 300000);
  socket.on("error", () => {});
  socket.on("message", (raw) => {
    try {
      const message = JSON.parse(raw.toString());
      if (message.type === "hello" && !socket.runner) {
        if (
          !limit("runner:" + req.socket.remoteAddress, 20) ||
          pending.size >= 100
        )
          return socket.close();
        if (
          !/^[0-9a-f-]{36}$/i.test(message.id) ||
          typeof message.name !== "string" ||
          !Array.isArray(message.providers)
        )
          return socket.close();
        const entry = {
          inventory: publicInventory(message.inventory),
          id: message.id,
          name: message.name.slice(0, 80),
          projects: Array.isArray(message.projects)
            ? message.projects
                .filter((p) => p && /^[a-z0-9][a-z0-9-]{0,63}$/.test(p.id))
                .slice(0, 200)
                .map((p) => ({
                  id: p.id,
                  name: String(p.name || p.id).slice(0, 100),
                  deploy: p.deploy === true,
                  empty: p.empty === true,
                  readOnly: p.readOnly === true,
                }))
            : [],
          browser: message.browser === true,
          isolationDomain:
            typeof message.isolationDomain === "string"
              ? message.isolationDomain.slice(0, 100)
              : "",
          providers: message.providers
            .filter((p) => ["codex", "claude", "antigravity"].includes(p.id))
            .slice(0, 3),
          socket,
        };
        const saved = store.get("runner:" + entry.id);
        if (
          saved &&
          typeof message.token === "string" &&
          hash(message.token) === saved.hash
        ) {
          entry.owner = saved.owner || primaryOwner;
          accept(entry);
          return;
        }
        const code = randomBytes(6).toString("hex").toUpperCase();
        pending.set(code, { ...entry, until: Date.now() + 300000 });
        send(socket, { type: "pair", code });
        return;
      }
      if (!socket.paired) return;
      const runner = socket.runner;
      if (message.type === "profile") {
        runner.inventory = publicInventory(message.inventory);
        if (Array.isArray(message.projects))
          runner.projects = message.projects
            .filter((p) => p && /^[a-z0-9][a-z0-9-]{0,63}$/.test(p.id))
            .slice(0, 200)
            .map((p) => ({
              id: p.id,
              name: String(p.name || p.id).slice(0, 100),
              deploy: p.deploy === true,
              empty: p.empty === true,
              readOnly: p.readOnly === true,
            }));
        const known = store.get("runners") || [];
        store.set(
          "runners",
          known.map((r) =>
            r.id === runner.id
              ? { ...r, inventory: runner.inventory, projects: runner.projects }
              : r,
          ),
        );
        notify();
        return;
      }
      if (message.type === "events" && Array.isArray(message.rows)) {
        let after = store.get("after:" + runner.id) || 0;
        for (const row of message.rows.slice(0, 1000)) {
          const task = store.task(row.taskId);
          if (
            !task ||
            task.runner !== runner.id ||
            !Number.isSafeInteger(row.seq) ||
            row.seq <= 0
          )
            continue;
          if (!owns(task, runner.owner)) continue;
          store.receive(runner.id, row);
          if (row.event?.type === "approval")
            store.claim("approval:" + row.event.id, {
              ...row.event,
              taskId: task.id,
              status: "pending",
            });
          if (row.event?.type === "approval-resolved") {
            const a = store.get("approval:" + row.event.id);
            if (a)
              store.set("approval:" + row.event.id, {
                ...a,
                status: "resolved",
              });
          }
          if (row.event?.type === "checkpoint")
            store.set(
              "checkpoint:" + task.conversationId,
              row.event.checkpoint,
            );
          if (row.event?.type === "deploy-receipt")
            store.patchTask(task.id, { deployment: row.event.deployment });
          if (
            row.event?.type === "native-queue-ready" &&
            ["codex", "claude"].includes(task.provider)
          )
            store.patchTask(task.id, {
              nativeQueue: true,
              nativeQueueSteer: task.provider === "codex" && row.event.steer === true,
            });
          if (
            row.event?.type === "native-queue-items" &&
            ["codex", "claude"].includes(task.provider) &&
            Array.isArray(row.event.items)
          )
            store.patchTask(task.id, {
              nativeQueueItems: row.event.items,
              nativeQueueComplete: row.event.complete === true,
            });
          if (row.event?.type === "workspace")
            store.patchTask(task.id, { workspace: row.event.workspace });
          after = Math.max(after, row.seq);
        }
        store.set("after:" + runner.id, after);
        send(socket, { type: "ack", seq: after });
        for (const task of store
          .tasks()
          .filter((t) => t.runner === runner.id && t.status === "failed")) {
          const next = continueAfterQuota(store, task, runner);
          if (next) dispatch(next);
        }
        if (message.rows.length) notify();
      }
      if (message.type === "receipt") {
        const task = store.task(message.id);
        if (task?.runner === runner.id && owns(task, runner.owner)) {
          store.status(task.id, message.status, message.nativeId);
          notify();
        }
      }
      if (message.type === "rejected") {
        const task = store.task(message.id);
        if (task?.runner === runner.id && owns(task, runner.owner)) {
          store.status(task.id, "failed");
          store.event(task.id, { type: "error", text: message.reason });
          notify();
        }
      }
    } catch {
      /* Reject malformed messages without returning native/private data. */
    }
  });
  socket.on("close", () => {
    clearTimeout(timeout);
    for (const [code, row] of pending)
      if (row.socket === socket) pending.delete(code);
    if (socket.runner && runners.get(socket.runner.id)?.socket === socket) {
      runners.delete(socket.runner.id);
      notify();
    }
  });
});
const recovery = setInterval(() => {
  for (const task of store.tasks()) {
    if (task.status === "queued") dispatch(task);
    else if (task.status === "failed") {
      const next = continueAfterQuota(store, task, runners.get(task.runner));
      if (next) {
        dispatch(next);
        notify();
      }
    }
  }
}, 10000);
server.listen(port, host, () =>
  console.log(`Agent Workspace: ${origin.origin}`),
);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    clearInterval(recovery);
    for (const client of wss.clients) client.close();
    for (const res of clients.keys()) res.end();
    server.close(() => {
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  });
