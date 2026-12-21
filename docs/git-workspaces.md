# Repository workspaces and Git operations

Each configured repository has one protected `main` worktree, visible at
`workspace/<repository>/main`. Task changes live in separate feature worktrees at
`workspace/<repository>/features/<conversation-id>`, on `brain/<conversation-id>`.
Continuing a conversation or switching providers retains that feature worktree.
A conversation can open related repositories through `repository_workspace`, each
with its own feature and Git receipts. The protected `main` folder tracks the
configured `baseBranch` (default `main`); all sync, merge, PR and cleanup operations
use that actual branch. Plain folders connect without initializing Git and retain
their original files; they have no Git actions.
The Workspace panel lists both kinds and allows directory and text-file browsing.
Private authentication files, repository internals and generated directories are
excluded from previews.

Existing repositories are imported without changing their current branch or
uncommitted files. An existing main worktree is exposed through a directory alias;
a missing main worktree is created separately. Other existing worktrees are shown
as imported features and protected from automatic cleanup until their original
runtime ownership has been checked.

Git actions have explicit directions:

| Request                 | Operation                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| Update main             | Fetch origin/main and fast-forward the clean main worktree                                        |
| Merge main into feature | Fetch origin/main and merge it into the selected feature                                          |
| Push                    | Push the selected feature normally, setting its upstream                                          |
| Merge feature into main | Merge its exact commit through an open feature → main PR, passing CI and normal repository gates  |
| Clean                   | Remove an inactive, clean, managed feature only after its exact HEAD is verified merged into main |

An ambiguous “merge main” requires resolving the intended direction before a
mutation. A prepared operation includes the branch, HEAD, working changes and
main HEAD. It expires after ten minutes, can execute only once, and is rejected
if the reviewed state changes or another task starts using the feature. Merge
conflicts are preserved for resolution; there is no automatic reset, force push,
main deletion or unrelated-worktree deletion. Cleanup preserves the remote branch.
A squash merge requires a merged PR receipt matching the exact feature HEAD.

The Deploy when finished toggle is a separate delivery intent. It does not change
Git directions, authorize bypassing repository rules, or approve protected release
gates. OFF prevents automatic delivery; an explicit subsequent Git request remains
possible through the reviewed operations.

## Workspace tree and changes

The sidebar Workspace opens the current conversation's repository/worktree when
its branch is registered. Main and other features remain selectable. The Files
view lazily expands directories while keeping the tree visible beside a read-only
text preview on desktop. Mobile switches between Files and Preview without
collapsing the opened tree. Repository options contain the explicit Git plans;
viewing files never stages, commits, pushes or merges them.

Changes supports all changes since the main merge base, unstaged/new files,
staged changes and committed feature changes separately. Refresh obtains a new
read-only snapshot. The authenticated runner resolves only configured worktrees;
callers cannot supply arbitrary filesystem roots or Git revisions. Private paths,
symlinks and traversal are excluded just like file previews. Git external diff
programs and text conversion are disabled. Lists stop at 300 visible entries and
patches at 256 KiB, with explicit truncation notices. The existing 512 KiB text-file
preview limit still applies to new untracked files. Binary files are not rendered
as editable code, and the viewer does not initialize Git in a plain folder.
