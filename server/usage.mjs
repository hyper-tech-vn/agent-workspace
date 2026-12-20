import { query } from "@anthropic-ai/claude-agent-sdk";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { Rpc, nativeEnvironment } from "./adapters/rpc.mjs";
const exec = promisify(execFile),
  cache = new Map(),
  pending = new Map();
let collection = Promise.resolve();
const finite = (n) => typeof n === "number" && Number.isFinite(n);
const percent = (n) => (finite(n) && n >= 0 && n <= 100 ? n : null);
const epoch = (n) => (finite(n) && n > 0 ? n * 1000 : null);
export function codexUsage(raw, observedAt = Date.now()) {
  const limits =
    raw.rateLimitsByLimitId && Object.keys(raw.rateLimitsByLimitId).length
      ? Object.entries(raw.rateLimitsByLimitId)
      : [["codex", raw.rateLimits]];
  const windows = [];
  for (const [id, limit] of limits) {
    if (!limit) continue;
    for (const key of ["primary", "secondary"]) {
      const w = limit[key];
      if (!w) continue;
      windows.push({
        id: id + ":" + key,
        group: limit.limitName || id,
        label: finite(w.windowDurationMins)
          ? w.windowDurationMins === 10080
            ? "1 week"
            : w.windowDurationMins % 60 === 0
              ? `${w.windowDurationMins / 60}h`
              : `${w.windowDurationMins}m`
          : key,
        usedPercent: percent(w.usedPercent),
        durationMinutes: finite(w.windowDurationMins)
          ? w.windowDurationMins
          : null,
        resetsAt: epoch(w.resetsAt),
      });
    }
  }
  const credits = raw.rateLimits?.credits;
  return {
    provider: "codex",
    source: "Codex app-server account/rateLimits/read",
    observedAt,
    status: windows.length ? "available" : "unavailable",
    windows,
    ...(credits
      ? {
          credits: {
            unlimited: credits.unlimited === true,
            hasCredits: credits.hasCredits === true,
            balance:
              typeof credits.balance === "string" ? credits.balance : null,
          },
        }
      : {}),
    ordinaryUsageAllowed:
      typeof raw.ordinaryUsageAllowed === "boolean"
        ? raw.ordinaryUsageAllowed
        : null,
  };
}
export function antigravityUsage(raw, observedAt = Date.now()) {
  const windows = [];
  for (const group of raw.command?.data?.groups || [])
    for (const b of group.buckets || []) {
      const remaining = finite(b.remaining_fraction)
        ? percent(b.remaining_fraction * 100)
        : null;
      const reset =
        typeof b.reset_time === "string" ? Date.parse(b.reset_time) : NaN;
      windows.push({
        id: String(b.id),
        group: String(group.name),
        label: b.window === "weekly" ? "1 week" : String(b.window || b.name),
        remainingPercent: remaining,
        resetsAt: Number.isFinite(reset) ? reset : null,
      });
    }
  return {
    provider: "antigravity",
    source: "agy usage --json",
    observedAt,
    status: windows.length ? "available" : "unavailable",
    windows,
  };
}
export function claudeUsage(raw, observedAt = Date.now()) {
  if (raw.local_command !== "usage" || typeof raw.result !== "string")
    throw Error("Claude did not return a native usage command");
  const windows = [];
  for (const line of raw.result.split("\n")) {
    const m = line.match(
      /^([^:\n]+):\s*(\d+(?:\.\d+)?)% used(?:\s*·\s*(.*))?$/,
    );
    if (!m) continue;
    const reset = m[3]?.match(/(?:^|·)\s*resets\s+(.+)$/)?.[1] || null;
    const hours = m[3]?.match(/\bof (\d+(?:\.\d+)?)h\b/);
    windows.push({
      id: m[1].toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      group: m[1],
      label: /week/i.test(m[1]) ? "1 week" : hours ? hours[1] + "h" : m[1],
      usedPercent: percent(Number(m[2])),
      resetsAt: null,
      resetLabel: reset,
    });
  }
  return {
    provider: "claude",
    source: "Claude native /usage (reported display precision)",
    observedAt,
    status: windows.length ? "available" : "unavailable",
    windows,
  };
}
export function claudeStructuredUsage(raw, observedAt = Date.now()) {
  const windows = [];
  if (raw.rate_limits_available && raw.rate_limits) {
    for (const [id, window] of Object.entries(raw.rate_limits)) {
      if (
        !window ||
        typeof window !== "object" ||
        !("utilization" in window) ||
        !/^five_hour$|^seven_day(?:_|$)/.test(id)
      )
        continue;
      const reset =
        typeof window.resets_at === "string"
          ? Date.parse(window.resets_at)
          : NaN;
      windows.push({
        id,
        group: id.replaceAll("_", " "),
        label: id === "five_hour" ? "5h" : "1 week",
        usedPercent: percent(
          finite(window.utilization_precise)
            ? window.utilization_precise
            : window.utilization,
        ),
        thresholdUsedPercent: percent(window.utilization),
        resetsAt: Number.isFinite(reset) ? reset : null,
      });
    }
  }
  return {
    provider: "claude",
    source: "Claude SDK native get_usage (pinned CLI)",
    observedAt,
    status: windows.length ? "available" : "unavailable",
    windows,
    reason:
      raw.rate_limits_available === false
        ? "Subscription windows do not apply or are unavailable for this native account"
        : undefined,
  };
}
export function claudeContext(raw, observedAt = Date.now()) {
  return {
    model: raw.model,
    usedTokens: finite(raw.totalTokens) ? raw.totalTokens : null,
    limitTokens: finite(raw.rawMaxTokens) ? raw.rawMaxTokens : null,
    percent: finite(raw.percentage) ? raw.percentage : null,
    precision: "provider-estimate",
    source: "Claude SDK getContextUsage summary; effective compaction window",
    observedAt,
    categories: (raw.categories || []).map((c) => ({
      id: c.id,
      name: c.name,
      tokens: c.tokens,
      kind: c.kind,
    })),
  };
}
async function readClaude(cwd) {
  let release;
  const held = new Promise((r) => (release = r)),
    abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), 25000);
  async function* prompt() {
    await held;
  }
  const q = query({
    prompt: prompt(),
    options: {
      cwd,
      pathToClaudeCodeExecutable: execFileSync("/usr/bin/which", ["claude"], {
        encoding: "utf8",
      }).trim(),
      env: nativeEnvironment(),
      settingSources: ["user", "project", "local"],
      abortController,
    },
  });
  try {
    if (
      typeof q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !==
      "function"
    )
      throw Error("Native structured usage is unavailable");
    return claudeStructuredUsage(
      await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
        skipBehaviors: true,
      }),
    );
  } finally {
    release();
    clearTimeout(timer);
    q.close();
  }
}
export function claudeRateLimit(info, observedAt = Date.now()) {
  return {
    provider: "claude",
    source: "Claude SDK rate_limit_event",
    observedAt,
    status: "partial",
    windows: [
      {
        id: info.rateLimitType || "native-limit",
        group: info.rateLimitType || "Native limit",
        label: info.rateLimitType?.startsWith("seven_day")
          ? "1 week"
          : info.rateLimitType === "five_hour"
            ? "5h"
            : info.rateLimitType || "Native limit",
        usedPercent: percent(
          finite(info.utilization) ? info.utilization * 100 : null,
        ),
        resetsAt: epoch(info.resetsAt),
        status: info.status,
      },
    ],
  };
}
export async function readUsage(
  provider,
  cwd,
  { threadId, force = false } = {},
) {
  if (!["codex", "claude", "antigravity"].includes(provider))
    throw Error("Unsupported usage provider");
  const key = provider + ":" + (threadId || ""),
    saved = cache.get(key);
  if (!force && saved && Date.now() - saved.observedAt < 30000) return saved;
  if (pending.has(key)) return pending.get(key);
  const work = collection.then(async () => {
    try {
      let result;
      if (provider === "codex") {
        const rpc = new Rpc("codex", ["app-server"], cwd);
        try {
          await rpc.call("initialize", {
            clientInfo: { name: "brain_usage", version: "1" },
            capabilities: { experimentalApi: true },
          });
          rpc.notify("initialized", {});
          result = codexUsage(
            await rpc.call(
              "account/rateLimits/read",
              threadId ? { threadId } : {},
            ),
          );
        } finally {
          rpc.close();
        }
      } else if (provider === "claude") {
        try {
          result = await readClaude(cwd);
        } catch {
          const { stdout } = await exec(
            "claude",
            ["-p", "/usage", "--output-format", "json"],
            {
              cwd,
              env: nativeEnvironment(),
              timeout: 15000,
              maxBuffer: 1024 * 1024,
            },
          );
          result = claudeUsage(JSON.parse(stdout));
        }
      } else {
        const args =
          provider === "antigravity"
            ? ["usage", "--json"]
            : ["-p", "/usage", "--output-format", "json"];
        const { stdout } = await exec(
          provider === "antigravity" ? "agy" : "claude",
          args,
          {
            cwd,
            env: nativeEnvironment(),
            timeout: 30000,
            maxBuffer: 1024 * 1024,
          },
        );
        const raw = JSON.parse(stdout);
        result =
          provider === "antigravity" ? antigravityUsage(raw) : claudeUsage(raw);
      }
      cache.set(key, result);
      return result;
    } catch {
      return {
        provider,
        source: "Native CLI",
        observedAt: Date.now(),
        status: "unavailable",
        windows: [],
        reason:
          "Provider usage could not be read. No limit, remaining balance or reset time was inferred.",
      };
    } finally {
      pending.delete(key);
    }
  });
  collection = work.catch(() => {});
  pending.set(key, work);
  return work;
}
