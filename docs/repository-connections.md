# Connect folders, GitHub and related repositories

Open **Workspace → Connect repositories** on a paired runner.

- **Connect folder** uses an existing folder on that runner. A Git root imports
  that repository; a parent containing Git roots imports its immediate repositories.
  If neither applies, it connects the original plain folder. Nothing is uploaded
  from the browser device, and existing changes, branches and remotes are preserved. Linked worktrees of the
  same Git repository are recognized together instead of creating duplicate
  projects. Bare Git repositories require a working checkout and are not
  exposed as ordinary folders.
- **GitHub** shows the account actually returned by native `gh api user`. Select
  your account or an accessible organization, list repositories, then connect
  selected repositories. **Select all** connects an organization in one request.
  GitHub's existing permissions still govern cloning and pushing.

Install the official GitHub CLI and run `gh auth login --web --hostname github.com`
**on the runner** if needed. Complete its normal browser authorization, then use
**Refresh GitHub account**. The web never imports CLI tokens or credential files.
Repository code, dependency installation and deployment do not run during connection.
Clones use the selected repository's default branch with partial, single-branch Git
history, and live under the runner's private state directory.

Connections continue when the browser closes. Reopen this panel for durable status
and per-repository results. Repeated requests with the same identity do not replay
clones. If the runner restarts during a connection, its status becomes uncertain;
inspect existing destinations before retrying. Partial files are retained, never
silently removed. Completed connections and runner pairing survive app releases.

## Existing folders and local configuration

A runner started with `--workspace /path/to/projects` permits imports under that
folder by default. This can be a repository, an existing plain folder, or a parent
of repositories. To permit other locations, configure `connectionRoots` locally:

```json
{
  "workspaces": "/home/developer/.workspace/worktrees",
  "connectionRoots": ["/home/developer/projects"],
  "projects": []
}
```

Real paths must stay inside these roots, including through symlinks. Private and
credential paths are excluded. Connections are persisted separately in a private
runner registry; web requests cannot install deployment commands or overwrite
trusted local project profiles. Project additions refresh without restarting
active tasks. Shared skills/tools retain their own native configuration and sync.

A **plain folder** has no Git branches or automatic PR/deployment path. Authorized
edits use its original files. The application never initializes Git or commits
existing files automatically, and concurrent tasks cannot directly edit the same
plain folder. To use feature worktrees, initialize Git explicitly and then update
its local project configuration/reconnect it as a repository.

## Architecture and multi-repository tasks

**Workspace → Architecture** lists current base revisions, configured architecture
summaries and repository dependencies. Read current instructions and architecture
files from each entry. Their hashes and truncation indicators are shown; use the
Workspace file browser or `repository_read` for full instructions. Summaries are
navigation hints with a source revision. A changed revision is labelled stale,
not silently presented as current production evidence.

Organization-specific context stays in local/private configuration:

```json
{
  "id": "api",
  "path": "/home/developer/projects/api",
  "repository": "https://github.com/example/api",
  "baseBranch": "main",
  "context": {
    "revision": "0123456789abcdef0123456789abcdef01234567",
    "summary": "API owns business authorization; worker consumes durable jobs.",
    "dependencies": ["worker"],
    "documents": ["docs/architecture.md", "docs/release.md"]
  }
}
```

The shared task MCP exposes `repository_catalog`, `repository_context`,
`repository_read` and `repository_workspace`. Agents load relevant documents on
demand, keeping the full organization out of every prompt. Open a related
repository with `repository_workspace` before edits: the same conversation gets
its own distinct feature in each Git repository. Provider handoff retains these
workspaces. `git_status` and `git_plan` accept the selected project; `git_apply`
rejects plans from unrelated conversations, and `publish_artifact` can publish
from an opened related workspace. Native filesystem permission requests still
apply; connecting a repository does not bypass them.

Each repository retains separate instructions, tests, PRs, release gates and
rollback. `workspace/<repository>/main` is always the protected base folder, but
its actual Git branch can have another name through `baseBranch`; sync, merge,
PR and cleanup use that configured base. Empty Git repositories are shown
explicitly and require an initial base commit before feature worktrees exist.
