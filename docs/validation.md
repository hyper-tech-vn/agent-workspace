# Preview validation

Verified on macOS on 20 December 2026:

- Codex CLI 0.179.0: native Sol task, web task, and resume of the same native session.
- Claude Code 2.1.237: normal native login, task, web task, and session resume.
- Antigravity CLI 1.6.1: cached native login, streaming JSON task, web task, and conversation resume.
- Three native resume probes ran concurrently and each returned its own previous marker.
- One logical task continued through Codex, Claude, Antigravity and back to the original Codex session. Claude selected a new codename; Antigravity and the resumed Codex returned it along with the original task code and shared AGENTS.md marker.
- One initial Antigravity turn returned an empty SUCCESS and required an explicit follow-up. The adapter now treats empty successful output as a failure rather than silently reporting completion; no automatic task replay was added.
- Browser pairing used a single-use code from the runner. Restarting hub and runner reused the connection token and retained chats.
- Desktop and 390px Chrome viewport rendered real responses; mobile had no horizontal document overflow. Neutral and provider accent selection worked.
- Automated transport fixture verifies authentication, origin rejection, one-use pairing, duplicate task delivery, hub restart during a native process, event deduplication and runner revocation.

These checks do not establish physical-phone behavior, production readiness, container deployment, interactive approvals, image transfer or browser-control parity. Native probes use paid subscriptions and are deliberately excluded from CI. The CLI protocol adapters should be verified against the actual installed CLI version when upgrading.
