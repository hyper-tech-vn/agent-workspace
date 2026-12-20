# Architecture

The hub authenticates a single owner, stores display events and task dispatch receipts, and serves a responsive web client. A runner makes an outbound WebSocket connection from a developer machine. Pairing requires a short-lived code shown in the runner terminal and entered in an authenticated web session. The runner receives its own revocable connection token over that socket; native provider credentials never leave the machine.

Each logical task belongs to one runner and workspace, with provider-specific native sessions underneath. Provider switching at stopped turn boundaries transfers the task goal, visible outcomes and shared instruction/skill references. Returning to a provider resumes its own native session with only the intervening context. A transactional task head prevents two clients from continuing the same old checkpoint. Theme changes only affect appearance. See provider-handoff.md for the architecture and research sources.

Task IDs are unique and persisted before execution. Repeated delivery of the same ID returns existing state. Browser or hub disconnect does not terminate CLI processes. Runner events are stored locally and replayed by sequence after reconnect. Runner process restart marks unfinished tasks uncertain; it does not rerun them.

Initial adapters use official non-interactive CLI protocols. Approval behavior differs by provider and is shown explicitly; unsupported capabilities must remain disabled. Native instructions, skills, MCP configuration and account selection remain under the native CLI. Do not pretend that a CLI print adapter has the full approval/browser capabilities of an app-server or ACP adapter.
