# Provider handoff architecture

Decision: a task belongs to Agent Workspace, not to a native CLI session. Native sessions are provider-specific execution contexts under that durable task.

## Boundaries

```mermaid
flowchart TB
  UI[Web and mobile UI] --> Core[Task core: journal, checkpoints, artifacts, leases]
  Core --> Context[Context builder: goal, verified state, relevant instructions, delta]
  Context --> Runner[Paired runner and capability negotiation]
  Runner --> Codex[Codex app-server adapter]
  Runner --> Claude[Claude SDK or ACP adapter]
  Runner --> Agy[Antigravity ACP adapter]
  Codex --> Tools[Shared MCP services and policy broker]
  Claude --> Tools
  Agy --> Tools
```

The diagram is the target architecture. The current preview implements native print/JSON adapters, durable task lineage, pairing and context handoff. App-server/ACP approval bridges and the shared MCP policy broker remain to be implemented; do not infer those capabilities from this diagram.

## Task, run and native session

- The task owns the goal, constraints, current branch/worktree, approvals, verified outcomes, artifacts and next action.
- Each user turn creates a run with a stable dispatch ID. A task has one current head, advanced transactionally. Two clients cannot both continue an old head.
- Each provider has its own native session IDs. Switching provider starts or resumes that provider's session; it never copies another provider's private session format.
- Returning to a provider resumes its own previous session and injects only the intervening visible task events. A first-time provider gets the task goal and bounded visible history.
- Switch at a stopped turn boundary. A running tool is not cancelled and replayed under another provider. Failed runs may hand off after the native process exits. Uncertain runs require reconciliation first.
- The same task initially stays on one paired runner/workspace. Cross-machine transfer needs an explicit Git/worktree and artifact snapshot protocol; a shared task title alone is insufficient.

The preview carries visible user/assistant outcomes and Git revision/status. It does not transfer hidden reasoning or promise identical model behavior. If history exceeds its budget, the packet reports omitted turns; the receiver must obtain a checkpoint before relying on those decisions.

## Context and token efficiency

Use a versioned ContextPack containing the original goal and constraints, verified checkpoint with evidence references, current worktree revision, unresolved questions, relevant instruction/skill hashes, and the journal delta since that native session last ran. Keep full logs and large artifacts outside the prompt and retrieve them by scoped references. Budget by the selected model's actual context capacity; report measured provider usage separately from character-based display limits.

Checkpoint entries should distinguish user authorization, observed facts, model conclusions and pending actions. A summary cannot grant deployment permission. Tool receipts remain authoritative for whether an action executed. A provider switch must not replay a push, release or other mutation merely because the new model has not seen it.

## Instructions and skills

Keep provider-neutral project policy in AGENTS.md and reusable workflows in .agents/skills/<name>/SKILL.md. Load skill metadata first; load the body and reference files only when relevant. Version/hash the source used for each run.

Native discovery differs. Codex and Antigravity discover AGENTS.md and shared skills, while Claude documents .claude/skills. Its adapter should reference the canonical source through a managed view or an explicit context/tool reference. Do not overwrite existing CLAUDE.md, GEMINI.md, personal instructions or user-owned skills. Native discovery needs a real version-specific capability check, rather than assuming every CLI reads the same directory.

Instructions guide behavior; authorization and resource limits must also be enforced by the runtime. Provider-specific rules remain visible as a compatibility difference, not silently merged into a new permission.

## Tools and permissions

Expose common external capabilities via MCP: browser, Git/CI, artifacts and task context. Keep a stable tool contract with task/run IDs, scope, effect classification, operation ID, timeout, cancellation and a durable result receipt. Credentials resolve on the runner/service, never from a web-uploaded provider token.

MCP standardizes tool/context exchange; it does not define the application's task memory or guarantee mutation idempotency. The broker must own those rules. Native built-in filesystem and terminal tools still differ by CLI. The UI must show missing capabilities instead of pretending tool parity. Enforce one writer per worktree; parallel writing tasks need separate worktrees and an explicit merge step.

Use ACP as the common adapter contract where the actual agent advertises the required capabilities; negotiate versions and optional features. Reuse the maintained @agentclientprotocol/codex-acp adapter built on Codex app-server, @agentclientprotocol/claude-agent-acp built on the Claude Agent SDK, and Antigravity native agy acp. Keep a direct native adapter only where a required capability is not yet exposed or version-compatible. Do not require a preview protocol version or rewrite a working native engine solely for uniformity.

Compatibility must be tested before selecting an adapter version. The current Claude ACP README requires Claude Code 2.1.327+ when supplying MCP servers/settings over stdin; the tested native Mac CLI is 2.1.237. Use a compatible pinned adapter/runtime or its pinned bundled CLI after validation, rather than assuming the installed binary supports every current adapter feature. Codex ACP documents CODEX_PATH for selecting an existing Codex binary; that binary still needs a compatible app-server protocol.

## Sources checked on 20 December 2026

- [MCP architecture and scope](https://modelcontextprotocol.io/docs/learn/architecture)
- [ACP session setup](https://agentclientprotocol.com/protocol/session-setup)
- [Antigravity ACP](https://antigravity.google/docs/cli/acp/)
- [Codex ACP adapter](https://github.com/agentclientprotocol/codex-acp)
- [Claude ACP adapter](https://github.com/agentclientprotocol/claude-agent-acp)
- [Agent Skills specification](https://agentskills.io/specification)
- [Claude skill discovery](https://code.claude.com/docs/en/skills)
- [Codex AGENTS.md discovery](https://developers.openai.com/codex/guides/agents-md)
- [Antigravity customization discovery](https://antigravity.google/docs/customization-discovery/)
- [OpenCode session/model switching](https://opencode.ai/docs/build/plugins/server/)

OpenCode is useful evidence for a provider-neutral session core. Its model switching is not proof that native Claude/Codex/Antigravity session files are interchangeable.
