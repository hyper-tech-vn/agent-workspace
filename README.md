# Agent Workspace

A self-hosted web workspace for native coding agents. Run Codex, Claude Code and Antigravity from one neutral interface, using the accounts and configuration on your own machine.

**Early preview.** Interactive adapters support native approvals, attachments,
workspace browsing and durable task checkpoints. Browser control and deployment
require an explicitly configured runner driver/profile. Keep loopback for local
use; hosted hubs require your own OIDC configuration and release controls.
Existing native sessions are not imported or enumerated; chats created here retain
their native session ID and can be resumed.

## Start locally

Requires Node.js 22.13+ and at least one CLI (`codex`, `claude`, or `agy`) available in PATH and signed in normally.

```sh
npm ci
npm start
```

Open `http://127.0.0.1:4400`. On first start, the hub prints a generated workspace password once. Save it locally; its salted hash and browser sessions persist in `.state/hub/`. For unattended initial setup, provide `WORKSPACE_PASSWORD` through your secret manager. Changing that variable after initialization does not rotate the stored password.

In another terminal, run the runner with the project you want to work in:

```sh
npm run runner -- --hub http://127.0.0.1:4400 --workspace /path/to/project
```

Click **Connect a runner**, then paste the five-minute code printed in that terminal. The code is single-use and requires an authenticated workspace session. This connects the runner; it does not upload provider tokens, keychains, SSH credentials or CLI configuration. Later runner restarts reconnect using a private connection token saved locally.

Choose a runner, provider and permission mode, then send a task. Different conversations can run concurrently. Close and reopen the page to return to your last chat. A network interruption refreshes state without starting a new task. A runner restart reconnects to surviving detached workers. If a worker no longer exists, its unfinished task becomes uncertain and is never automatically replayed.

## Repository connections

Open **Workspace → Connect repositories** to use an existing folder or clone
repositories with the GitHub CLI account on the runner. Select all repositories
in an organization when needed. **Architecture** and shared task tools provide
source-backed context across repositories, with a separate feature per Git repo.
See [connections and architecture](docs/repository-connections.md).

## Native authentication

Use the provider's normal login on the runner machine:

```sh
codex login
claude auth login
agy login
```

No browser extension is required. A CLI reporting an account does not guarantee its session can refresh; the first actual task is the authentication check. Subscription availability and supported models depend on your own provider account. Codex defaults to Sol; other providers keep their native configured model.

## Account and capability sync

The provider card shows the CLI account on the selected runner, separately from
the web login. Accounts and skill/tool catalogs refresh automatically every minute
and after reconnect, with a manual **Sync now** action. Shared skills are read again
before every turn; native provider configuration stays local. Unsupported discovery
is labelled unavailable, not zero. See [runner sync](docs/runner-sync.md) for shared
skill roots, MCP configuration and provider limitations.

## Permissions and themes

New conversations default to Full access under the runner account. Choose Edit workspace for the native provider’s workspace and approval controls or Read / plan for read-only work. You can select permissions for the next turn while a task is running. Finish the current turn and send a follow-up, or use **Stop and continue with selected permissions** to start a checkpoint-based continuation. Full access does not grant OS privileges or bypass authentication, configured read-only repositories, protected worktree operations, deployment intent or production release gates. Provider permissions are not equivalent OS sandboxes; use a separate account/container for untrusted code.

Each conversation keeps its own provider, runner and repository. After the current turn stops, select **Change provider** to import the conversation context immediately. Returning to a provider resumes that conversation’s native session and adds intervening work. The import uses a restricted native turn, while regular messages use the conversation’s selected permissions. The provider palette applies to the active conversation.

## Remote deployment

The runner connects outbound, so it can stay on a Mac while the hub is hosted elsewhere. Remote connections require HTTPS/WSS. Configure `WORKSPACE_HOST`, `WORKSPACE_PORT`, `WORKSPACE_ORIGIN` and `WORKSPACE_STATE`, terminate TLS at your own reverse proxy, persist the hub database, and run it as a dedicated unprivileged user. Do not expose the development server directly. The workspace is single-owner. Generic OIDC sign-in supports a pinned owner; multi-user tenancy is not implemented.

For production set `NODE_ENV=production`, `WORKSPACE_AUTH=oidc`, `WORKSPACE_ORIGIN` (HTTPS), `WORKSPACE_OIDC_ISSUER`, `WORKSPACE_OIDC_CLIENT_ID`, `WORKSPACE_OIDC_CLIENT_SECRET`, and `WORKSPACE_OIDC_OWNER_SUB`. Optionally pin a verified email with `WORKSPACE_OIDC_OWNER_EMAIL`. Register the exact callback `<WORKSPACE_ORIGIN>/auth/callback` with your identity provider. Secrets belong in your deployment secret manager. Production refuses password authentication. Login uses PKCE, nonce and one-use expiring state; browser sessions expire 24 hours after sign-in and do not renew on activity. Sessions persist across releases and are scoped to the origin/client/owner. Upgrading from the previous session format requires signing in again.

The hub writes JSON session audit events to stdout. Login and logout events share a random audit ID with authenticated API response events. Response events record a fixed route label, method, status, completion, and body bytes submitted to the hub's HTTP response. These bytes exclude headers and transport framing and do not prove client receipt. Event streams produce their response record on finish or disconnect. Audit events omit query strings, parameters, response content, account identifiers, and credentials. Keep access and retention scoped to operational needs. Rollback against the same database also requires signing in again. When restoring a pre-upgrade database backup, expire its legacy sessions before serving traffic.

Optional `WORKSPACE_NAME` changes the visible product name. `WORKSPACE_ARCHIVE_URL` adds an HTTPS link to an existing workspace without importing or modifying its history.

Provider credentials remain on the runner, but prompts and projected responses are stored privately on both hub and runner. Treat both state directories and backups as private. Stop the runner before removing its state. Revocation API: authenticated `POST /api/runner/revoke` with its runner ID. A revoked runner needs a new approved pairing code.

## Development

```sh
npm test
```

See [Git and worktree rules](docs/git-workspaces.md), [provider handoff architecture](docs/provider-handoff.md) and [runtime architecture](docs/architecture.md). This repository contains only generic source and no company deployment, private skills, account material or previous private Git history.

MIT licensed. Native CLIs remain governed by their respective provider terms.

### Provider preferences

Open **Settings** in the sidebar to order Codex, Claude Code and Antigravity, set a model for each, and enable automatic fallback on confirmed quota exhaustion. Preferences persist per owner and runner. Native login stays on the runner. A fallback continues the same conversation and feature workspace with its checkpoint and existing permission/release gates; unknown failures stop for review. See [provider handoff](docs/provider-handoff.md#provider-settings-and-quota-fallback).
