/** Public metadata only. Never read credential files or serialize native config. */
import { publicModels, antigravityModels } from "./model-catalog.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { Rpc, nativeEnvironment } from "./adapters/rpc.mjs";
const exec = promisify(execFile);
const readers = new Set();
export function closeProfileReaders() {
  for (const close of readers) close();
  readers.clear();
}
const text = (s, max = 180) =>
  typeof s === "string"
    ? s.replace(/[\x00-\x1f\x7f]/g, "").slice(0, max)
    : null;
const identifier = (s) =>
  typeof s === "string" && /^[a-zA-Z0-9_.:/-]{1,160}$/.test(s) ? s : null;
const section = (status = "unavailable", items = []) => ({ status, items });
export function publicProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const account = raw.account || {};
  const clean = {
    version: 1,
    observedAt: Number.isFinite(raw.observedAt) ? raw.observedAt : 0,
    account: {
      status: ["signed-in", "signed-out", "unavailable"].includes(
        account.status,
      )
        ? account.status
        : "unavailable",
      email:
        typeof account.email === "string" &&
        /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(account.email)
          ? account.email.slice(0, 254)
          : null,
      method: text(account.method),
      plan: text(account.plan),
      organization: text(account.organization),
      source: text(account.source),
    },
    skills: section(),
    models: publicModels(raw.models),
    tools: section(),
  };
  if (clean.account.status !== "signed-in") clean.account.email = null;
  for (const key of ["skills", "tools"]) {
    const s = raw[key] || {};
    clean[key] = {
      status: ["available", "partial", "unavailable"].includes(s.status)
        ? s.status
        : "unavailable",
      items: [],
    };
    if (
      Array.isArray(s.items) &&
      (s.items.length > 80 ||
        (key === "tools" &&
          s.items.some((t) => Array.isArray(t.tools) && t.tools.length > 40)))
    )
      clean[key].status = "partial";
    for (const item of (Array.isArray(s.items) ? s.items : []).slice(0, 80)) {
      const name = identifier(item.name);
      if (!name) continue;
      clean[key].items.push({
        name,
        source: text(item.source),
        enabled: item.enabled !== false,
        ...(key === "tools"
          ? {
              status: [
                "connected",
                "configured",
                "failed",
                "needs-auth",
                "pending",
                "disabled",
                "unknown",
              ].includes(item.status)
                ? item.status
                : "unknown",
              tools: (Array.isArray(item.tools) ? item.tools : [])
                .map(identifier)
                .filter(Boolean)
                .slice(0, 40),
            }
          : {}),
      });
    }
  }
  return clean;
}
export function codexAccount(raw) {
  const a = raw.account;
  return {
    status: a ? "signed-in" : "signed-out",
    email: a?.type === "chatgpt" ? a.email : null,
    method: a?.type,
    plan: a?.planType,
    organization: a?.workspaceName,
    source: "Codex account/read",
  };
}
export function claudeAccount(a) {
  // Native auth status resolves the active backend, including API-key/3P overrides.
  return {
    status:
      a.loggedIn === true
        ? "signed-in"
        : a.loggedIn === false
          ? "signed-out"
          : "unavailable",
    email: a.email,
    method: a.authMethod || a.apiProvider,
    plan: a.subscriptionType,
    organization: a.orgName,
    source: "Claude auth status --json",
  };
}
export function antigravityAccount(stdout, code) {
  const email = stdout.match(
    /^Signed in as ([^\s@<>]+@[^\s@<>]+) \(([^\n]+)\)\.?\s*$/m,
  );
  return {
    status:
      code === 0 ? "signed-in" : code === 1 ? "signed-out" : "unavailable",
    email: code === 0 ? email?.[1] : null,
    method: code === 0 ? email?.[2] : null,
    source: "Antigravity login --status",
  };
}
async function command(command, args, cwd) {
  return exec(command, args, {
    cwd,
    env: nativeEnvironment(),
    encoding: "utf8",
    timeout: 12000,
    maxBuffer: 2 * 1024 * 1024,
  });
}
export async function collectProfile(provider, cwd, { sharedMcp = {} } = {}) {
  const raw = {
    observedAt: Date.now(),
    account: { status: "unavailable" },
    skills: section(),
    tools: section(),
  };
  if (provider === "codex") {
    const rpc = new Rpc("codex", ["app-server"], cwd);
    const close = () => rpc.close();
    readers.add(close);
    try {
      await rpc.call(
        "initialize",
        {
          clientInfo: { name: "agent_workspace_profile", version: "1" },
          capabilities: { experimentalApi: true },
        },
        8000,
      );
      rpc.notify("initialized", {});
      try {
        raw.account = codexAccount(
          await rpc.call("account/read", { refreshToken: false }, 8000),
        );
      } catch {}
      try {
        const data = await rpc.call(
          "model/list",
          { limit: 100, includeHidden: false },
          8000,
        );
        raw.models = {
          status: "available",
          items: (data.data || []).map((m) => ({
            id: m.model || m.id,
            name: m.displayName || m.model || m.id,
          })),
        };
      } catch {}
      try {
        const data = await rpc.call(
          "skills/list",
          { cwds: [cwd], forceReload: true },
          8000,
        );
        raw.skills = section(
          "available",
          (data.data || [])
            .flatMap((c) => c.skills || [])
            .map((s) => ({
              name: s.name,
              source: s.scope,
              enabled: s.enabled,
            })),
        );
        if ((data.data || []).some((c) => c.errors?.length))
          raw.skills.status = "partial";
      } catch {}
      try {
        const data = await rpc.call(
          "mcpServerStatus/list",
          { limit: 100, detail: "toolsAndAuthOnly" },
          8000,
        );
        raw.tools = section(
          data.nextCursor ? "partial" : "available",
          (data.data || []).map((s) => ({
            name: s.name,
            source: "Codex native MCP",
            status:
              s.runtimeStatus === "authenticationRequired"
                ? "needs-auth"
                : s.runtimeStatus,
            tools: Object.keys(s.tools || {}),
          })),
        );
      } catch {}
    } finally {
      readers.delete(close);
      close();
    }
  } else if (provider === "claude") {
    try {
      raw.account = claudeAccount(
        JSON.parse(
          (await command("claude", ["auth", "status", "--json"], cwd)).stdout,
        ),
      );
    } catch (e) {
      try {
        raw.account = claudeAccount(JSON.parse(e.stdout));
      } catch {}
    }
    let release;
    const held = new Promise((r) => (release = r)),
      abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), 18000);
    let q;
    const close = () => {
      abortController.abort();
      q?.close();
    };
    readers.add(close);
    try {
      const executable = (
        await command(
          process.platform === "win32" ? "where" : "which",
          ["claude"],
          cwd,
        )
      ).stdout
        .trim()
        .split(/\r?\n/)[0];
      async function* prompt() {
        await held;
      }
      q = query({
        prompt: prompt(),
        options: {
          cwd,
          pathToClaudeCodeExecutable: executable,
          env: nativeEnvironment(),
          settingSources: ["user", "project", "local"],
          persistSession: false,
          abortController,
          mcpServers: sharedMcp,
        },
      });
      try {
        raw.models = {
          status: "available",
          items: (await q.supportedModels()).map((m) => ({
            id: m.value,
            name: m.displayName,
          })),
        };
      } catch {}
      const [commands, servers] = await Promise.all([
        q.supportedCommands(),
        q.mcpServerStatus(),
      ]);
      raw.skills = section(
        "available",
        commands
          .filter((c) => !c.builtin)
          .map((c) => ({
            name: c.name,
            source: "Claude native skills / commands",
          })),
      );
      raw.tools = section(
        "available",
        servers.map((s) => ({
          name: s.name,
          source: s.source || s.scope || "Claude native MCP",
          status: s.status,
          tools: (s.tools || []).map((t) => t.name),
        })),
      );
    } catch {
    } finally {
      release();
      clearTimeout(timer);
      readers.delete(close);
      q?.close();
    }
  } else if (provider === "antigravity") {
    try {
      const r = await command("agy", ["login", "--status"], cwd);
      raw.account = antigravityAccount(r.stdout, 0);
    } catch (e) {
      raw.account = antigravityAccount(e.stdout || "", e.code);
    }
    try {
      raw.models = antigravityModels(
        (await command("agy", ["models"], cwd)).stdout,
      );
    } catch {}
    // This CLI does not expose a structured skill/tool inventory. Do not invent it.
    try {
      const r = await command("agy", ["mcp", "list"], cwd);
      if (r.stdout.trim() === "No MCP servers configured.")
        raw.tools = section("available");
    } catch {}
  } else throw Error("Unsupported provider");
  const shared = Object.keys(sharedMcp).map((name) => ({
    name,
    source: "Runner shared MCP",
    status: "configured",
    tools: [],
  }));
  if (shared.length) {
    raw.tools.items.push(
      ...shared.filter((s) => !raw.tools.items.some((t) => t.name === s.name)),
    );
    if (raw.tools.status === "unavailable") raw.tools.status = "partial";
  }
  return publicProfile(raw);
}
/** A failed refresh replaces old identity; never keep showing a previous account as current. */
export class ProfileSync {
  constructor(collect = collectProfile) {
    this.collect = collect;
    this.pending = null;
    this.snapshot = { version: 1, observedAt: 0, providers: {} };
  }
  refresh(providers, cwd, options = {}) {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      const profiles = {};
      // Serialize SDK/MCP discovery so a bounded runner does not start all CLIs together.
      for (const id of providers) {
        try {
          profiles[id] = await this.collect(id, cwd, options);
        } catch {
          profiles[id] = publicProfile({
            observedAt: Date.now(),
            account: { status: "unavailable" },
          });
        }
      }
      this.snapshot = {
        version: 1,
        observedAt: Date.now(),
        providers: profiles,
      };
      return this.snapshot;
    })().finally(() => (this.pending = null));
    return this.pending;
  }
}
export function publicInventory(raw) {
  const profiles = {};
  for (const id of ["codex", "claude", "antigravity"])
    if (raw?.providers?.[id]) profiles[id] = publicProfile(raw.providers[id]);
  return {
    version: 1,
    observedAt: Number.isFinite(raw?.observedAt) ? raw.observedAt : 0,
    providers: profiles,
  };
}
