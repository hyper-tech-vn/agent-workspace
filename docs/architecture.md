# Architecture

The authenticated hub stores owner-scoped tasks, display events, approvals,
checkpoints and files. A native runner connects outbound over TLS. Pairing uses a
short-lived, one-use code; the resulting revocable runner token remains in private
runner state. Native CLI authentication stays on the runner and is never imported
into the web client. OIDC supports explicitly configured identities, with each
identity requiring its own Unix user, native home and paired runner. An existing
installation retains its original owner and sessions during migration.

Each configured repository exposes a protected main worktree and separate feature
worktrees under its workspace directory. A conversation retains one feature
worktree across provider changes. The web Workspace panel browses both kinds and
prepares explicit, one-use Git plans. See [Git rules](git-workspaces.md).

The coordinator handles connection and event replay; independent job workers own
native turns and their SQLite journals. Generic local runners detach those workers.
Service deployments must use an independent worker supervisor: merely detaching a
process does not survive a systemd control-group restart. A trusted jobLauncher
implements `start UUID` and `status UUID` (printing `active` when live). Preserve
worker cgroups across coordinator deployments and bound aggregate native resources.
A missing worker becomes uncertain and requires explicit checkpoint recovery; no
native operation is silently rerun. Repeated delivery of the same task ID returns
its persisted receipt.

Codex uses app-server, Claude uses the official Agent SDK with the installed
native CLI, and Antigravity uses ACP. Permission requests become durable web
approvals, including Codex MCP elicitation. Decisions are scoped to a task and
consumed once. Unsupported native requests are declined. Native session IDs stay
provider-specific. Returning to a provider resumes its own session while shared
checkpoint/context tools provide the intervening work; the context prefix has a
bounded budget and references omitted history and skills instead of discarding
them. Theme changes only affect appearance.

Images and files use authenticated, owner-scoped APIs. Assigned inputs are hash
verified by the worker. Agents publish workspace artifacts through shared MCP;
private paths and workspace escapes are rejected. The client previews images,
opens a zoomable viewer and downloads through authenticated routes. Per-file and
owner quotas bound storage. Browser control is a separately configured trusted
driver, whose native manual-control lease must also be respected by agent MCP.

Deploy when finished is OFF for new conversations. It is available for editable
repositories with a configured trusted delivery profile. ON adds the repository's
normal test, feature push, PR/release, rollout monitoring and production acceptance
workflow. It does not replace or approve enforced reviewer/environment gates, and
a completed agent turn is not proof of a deployment. An explicit Deploy command
in chat follows the normal repository release workflow regardless of the auto
setting. A project without a start adapter can link deployment status to an
exact GitHub run and source. A green run remains distinct from verified rollout
and authenticated application acceptance. Keep exact release and rollback
receipts in the deployment platform.

An owner runner is a trusted coding environment. Separate hub state, Unix users,
credentials and resource pools before allowing unrelated owners; a client-supplied
runner identifier is not an OS sandbox. The web does not advertise a generic
untrusted multi-tenant execution service.

A configured project may expose a trusted `deployCommand` adapter implementing
`start <task UUID> <published source SHA>` and `status <task UUID>`, returning a
bounded JSON receipt. Shared deploy_start requires the current turn's deploy intent
and edit mode; deploy_status can follow the conversation's prior receipt. Production
platforms independently enforce source identity, CI/review, admission and rollback.
An adapter's rollout-healthy receipt remains distinct from authenticated UI acceptance.
Long task displays use the latest event window; indexed cursor reads retain earlier
activity without losing the final result after 10,000 events.
