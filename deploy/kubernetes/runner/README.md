# Kubernetes runner

The optional runner uses the same Hub protocol, repository worktrees and
authenticated artifact upload as a native runner. It pairs as a separate owner
runner. Each task's UUID names one Kubernetes Job with one attempt and a one-hour
deadline. Completed Jobs are garbage-collected, while the single-owner
filesystem PVC retains SQLite, provider session history and conversation
worktrees. Failed or deleted workers are reconciled by the coordinator; a
Kubernetes API timeout alone does not prove a worker stopped. Cancelled queued
workers check their persisted cancellation before touching the worktree.

Use one namespace and storage claim per trusted owner. Workers sharing the PVC
share that owner's trust boundary. Use native CLI login within the paired runner.
Do not copy credentials from another runner or mount service credentials, host
paths, the cluster admin config or container runtime sockets. Worker pods do not
receive a service account token. Keep the namespace free of application Secrets
and other PVCs because creating Jobs can otherwise grant indirect access to them.
The coordinator's Job permissions are confined to this namespace.

Select a retained node-local filesystem storage class and node topology
appropriate for SQLite. Before applying, configure both image references to the
same reviewed digest, set the real HTTPS Hub, exclude the site's public node IPs
and add an exact coordinator-only egress rule for the Kubernetes API (match the
service/endpoint address used by the cluster's policy plugin). Validate DNS, API
and Hub connectivity from their intended consumers. If provider sandboxing or
Chromium sandboxing fails in the cluster, diagnose the Pod Security, kernel and
runtime policy before broadening any pod permissions.

## Run an app and inspect the UI

Start the project's documented app on loopback with approved QA fixtures or a QA
backend. Its readiness URL must return success. The browser script runs in the
same pod and receives `PREVIEW_ORIGIN`. For example:

```sh
with-preview http://127.0.0.1:3000/health ./node_modules/.bin/next dev --hostname 127.0.0.1 -- ./output/inspect-ui.sh
```

Create the script for the requested UI steps. Use Playwright CLI snapshots for
locators and screenshot the verified screen. Save the image inside the task
workspace and use Brain's existing `publish_artifact` tool to attach it to chat.
The preview helper stops the app and browser processes when it completes or is
cancelled. The job provides an additional lifetime boundary. Use appropriate
fixture users for authentication and keep screenshots of credentials out of chat.

## Migration and rollback

Pair and validate a fresh canary, including provider authentication, dirty
workspace continuation, cancellation, exact GitHub pipeline lookup and screenshot
delivery. The reference config starts with no repository connections or release
adapter. Provision the approved repository profiles and validate exact release
routing independently. Running previews never invokes the daily test workflow or
changes release approval policy.

Before replacing the old runner identity, drain active jobs and back up state.
Move workspace and Git worktree metadata with their original path relationships,
then verify links and a real paused conversation with uncommitted edits. Provider
credentials require fresh login on the new runner. Test restore of the approved
workspace checkpoint before decommissioning the original. Keep the previous
runner/state available and never allow both coordinators to use the same identity
or SQLite files. A rollback pauses the new coordinator, re-enables the previous
one through the delivery workflow and preserves both PVCs.

For an existing runner, set `RUNNER_WORKER_LAYOUT` on the coordinator to a
read-only JSON configuration file. Supply `uid`, `gid`, `state`, `home` and a
`claims` array with `name`, `claim`, `path` and optional `readOnly` per mount.
Mount the same claims at the same absolute paths on the coordinator. Preserve
the original runner state path, workspace root and Git common directories.
Use a separate owner-only home for new CLI login. Keep the old coordinator
stopped while the pod uses its SQLite database or runner identity.
