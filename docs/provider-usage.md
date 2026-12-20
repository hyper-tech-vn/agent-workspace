# Provider quota and context

The composer displays a compact meter for the selected native provider. Its
Quota & context panel lists every returned quota group/window, reset time,
source and observation time. Account quota is shared with that account's other
CLI/app usage; it is not a web-only allowance.

- Codex reads `account/rateLimits/read` through the installed app-server. Window
  labels come from `windowDurationMins`; primary is not assumed to mean five
  hours. Missing secondary windows stay absent. Credits retain their native
  decimal balance and unit. A selected native thread is supplied when available;
  a failed thread-scoped request is not retried against an unrelated account.
- Claude reads structured native `get_usage` through the pinned official SDK.
  This SDK method is experimental, so it is feature-detected and tested against
  the installed CLI. It preserves precise utilization, the provider's separate
  threshold value, and ISO reset timestamps for five-hour, seven-day and returned
  model-specific windows. A native `/usage` fallback retains its reported display
  precision and reset label instead of inventing an epoch. API-only accounts may
  have no subscription windows.
- Antigravity uses `agy usage --json`, preserving its model groups, bucket names,
  remaining fractions and optional reset timestamps.

Quota requests do not generate model turns, read credential files or send native
credentials to the hub. Results have a short cache and an explicit refresh action.
Absent data means unknown, never zero usage, full remaining quota or unlimited.
Passing a reset timestamp does not locally refill the quota.

Context comes from the selected provider's native turn, not accumulated billing
usage or a hardcoded model-capacity table. Codex reports its most recent request
and `modelContextWindow`; Antigravity reports ACP `usage_update.used/size`. Claude
queries `getContextUsage` on the actual running SDK instance and uses its resolved
`rawMaxTokens` compaction window. Its token counts are labeled provider estimates.
A standalone CLI and SDK session can have different compaction policies, so the
standalone `/context` command is not substituted for the SDK runtime's window.
Deferred tool schemas, compact reserve and free space retain their native category
kinds. Switching providers shows that provider's last observed session context.
A missing or older report is displayed explicitly with its timestamp.

Protocol references:

- [Codex app-server](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)
- [Claude Agent SDK TypeScript](https://platform.claude.com/docs/en/agent-sdk/typescript)
- [Antigravity model quotas](https://antigravity.google/docs/cli/commands/usage/)
- [ACP session usage updates](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/docs/protocol/v1/prompt-turn.mdx)
