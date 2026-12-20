import { test } from "node:test";
import assert from "node:assert/strict";
import {
  codexUsage,
  antigravityUsage,
  claudeUsage,
  claudeStructuredUsage,
  claudeContext,
  claudeRateLimit,
} from "../server/usage.mjs";
test("Codex uses native window durations, preserves missing limits, and does not assume primary means five hours", () => {
  const r = codexUsage(
    {
      accountId: "NEVER_EXPORT",
      rateLimits: {
        primary: { usedPercent: 6, windowDurationMins: 10080, resetsAt: 1234 },
        secondary: null,
        credits: {
          hasCredits: true,
          unlimited: false,
          balance: "53237.9077815000",
        },
      },
    },
    1,
  );
  assert.equal(r.windows.length, 1);
  assert.equal(r.windows[0].label, "1 week");
  assert.equal(r.windows[0].resetsAt, 1234000);
  assert.equal(r.credits.balance, "53237.9077815000");
  assert.ok(!JSON.stringify(r).includes("NEVER_EXPORT"));
  assert.equal(
    codexUsage({ rateLimits: { primary: { usedPercent: 0 } } }).windows[0]
      .durationMinutes,
    null,
  );
});
test("Antigravity groups and five-hour/week buckets preserve exact native remaining fractions and unknown resets", () => {
  const r = antigravityUsage({
    command: {
      data: {
        groups: [
          {
            name: "Gemini",
            buckets: [
              {
                id: "g5",
                window: "5h",
                remaining_fraction: 0.967716217,
                reset_time: "2026-12-20T10:09:47Z",
              },
              { id: "gw", window: "weekly", remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });
  assert.equal(r.windows[0].remainingPercent, 96.7716217);
  assert.equal(r.windows[0].resetsAt, Date.parse("2026-12-20T10:09:47Z"));
  assert.equal(r.windows[1].label, "1 week");
  assert.equal(r.windows[1].resetsAt, null);
});
test("Claude structured subscription windows retain precise percentages, thresholds and timezone resets; API-only absence is unknown", () => {
  const r = claudeStructuredUsage({
    rate_limits_available: true,
    rate_limits: {
      five_hour: {
        utilization: 13,
        utilization_precise: 12.5,
        resets_at: "2026-12-20T13:00:00+00:00",
      },
      seven_day: {
        utilization: 90,
        utilization_precise: 89.1,
        resets_at: "2026-12-22T16:00:00+00:00",
      },
      seven_day_opus: null,
      extra_usage: { is_enabled: false },
    },
  });
  assert.equal(r.windows[0].usedPercent, 12.5);
  assert.equal(r.windows[1].usedPercent, 89.1);
  assert.equal(r.windows[1].thresholdUsedPercent, 90);
  assert.equal(r.windows.length, 2);
  assert.equal(r.windows[0].resetsAt, Date.parse("2026-12-20T13:00:00Z"));
  assert.deepEqual(
    claudeStructuredUsage({ rate_limits_available: false, rate_limits: null })
      .windows,
    [],
  );
});
test("Claude context uses the native effective compaction window and labels provider estimates instead of cumulative tokens or model capacity", () => {
  const r = claudeContext({
    model: "native-model",
    totalTokens: 48123,
    rawMaxTokens: 400000,
    maxTokens: 1000000,
    percentage: 12,
    categories: [{ name: "Deferred", tokens: 262600, kind: "deferred" }],
  });
  assert.equal(r.limitTokens, 400000);
  assert.equal(r.usedTokens, 48123);
  assert.equal(r.precision, "provider-estimate");
  assert.equal(r.categories[0].kind, "deferred");
  assert.equal(
    claudeRateLimit({
      rateLimitType: "five_hour",
      utilization: 0.4,
      resetsAt: 1200,
    }).windows[0].usedPercent,
    40,
  );
});
test("CLI fallback preserves reported reset labels without inventing a timestamp or parsing model-generated usage", () => {
  const r = claudeUsage({
    local_command: "usage",
    result:
      "Current session: 13% used · 1h 12m of 5h · resets Dec 20, 8pm (Asia/Ho_Chi_Minh)\nCurrent week (all models): 90% used · day 5 of 7 · resets Dec 22, 11pm (Asia/Ho_Chi_Minh)",
  });
  assert.equal(r.windows[0].label, "5h");
  assert.equal(r.windows[0].resetsAt, null);
  assert.match(r.windows[0].resetLabel, /8pm/);
  assert.throws(() => claudeUsage({ result: "fictional" }));
});
