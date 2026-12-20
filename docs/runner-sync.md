# Native accounts and automatic capability sync

The web account authenticates access to the hub. The provider account is the CLI's
active identity on the selected runner. They can be different. Each provider card
shows the native account, plan/backend when exposed, source and observation time.
API-key or external-cloud authentication may not expose an email; the UI does not
substitute the web owner's email. A reported login is not a successful task test.

A paired runner refreshes metadata every 60 seconds and after reconnect. **Sync
now** requests a fresh observation. Offline and older observations are labelled.
A failed read replaces the old identity with unavailable rather than claiming the
previous account is still active. Native credential refresh remains the CLI's job.
No login token, credential file, MCP URL, command arguments or environment values
are sent in these inventories. Tool discovery does not invoke discovered tools.

Codex uses `account/read`, `skills/list` and `mcpServerStatus/list` on app-server.
Claude uses `auth status --json` and SDK command/MCP discovery without sending a
model prompt. Antigravity uses `login --status`; its current CLI does not expose a
structured complete skill/tool catalog, so unsupported sections remain unavailable
or partial. Configured shared servers are labelled configured, never connected by
assumption. Display lists are bounded and truncation is labelled partial.

## Shared skills and tools

Use `.agents/skills/<name>/SKILL.md` in a repository, or `~/.agents/skills` for shared
user skills. Optional `sharedSkillRoots` in the runner's private `--config` file
adds roots (relative to the runner workspace or absolute). Valid frontmatter needs
`name` and `description`. Shared catalogs contain names, descriptions, paths and
content hashes, not complete instruction bodies. The task reads relevant files
when needed. Catalogs are refreshed before every turn, including native resumes.
Deleting or editing a skill takes effect on the next turn. Existing provider-native
skills and instructions continue to load through that provider's own configuration.
Provider-specific plugins are not automatically compatible with other providers.

`sharedMcp` configures portable MCP servers using the existing runner adapter
contract. For example, with a locally installed executable:

```json
{
  "sharedSkillRoots": ["/path/to/shared-skills"],
  "sharedMcp": {
    "my-tools": { "command": "/path/to/mcp-server", "args": [] }
  }
}
```

These two config fields are reloaded automatically and before task dispatch.
They apply to newly started turns; a running turn keeps its current connections.
Other runner settings, including project/deployment policy, require a runner
restart. Native discovery uses the runner workspace; repository-specific native
settings are resolved by the CLI in the actual task feature worktree.

Use a secret manager for server credentials. Its integration belongs in local
runner/deployment configuration, not this repository or hub inventory. Doppler,
OIDC vendors, Git hosting, company domains and production workflows are optional
integrations. No company account, private skill, existing organization or H1/H2
machine is required to start this project. Generic loopback and Kubernetes examples
are included in `deploy/`.
