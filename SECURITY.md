# Security and private state

This is a single-owner preview. Keep development on loopback. Remote hubs require HTTPS and owner authentication. Pairing authorizes execution in the runner's selected workspace, so only enter codes from your own runner terminal.

Provider credentials stay under the native CLI's normal account storage. Do not paste them into issues, pull requests, logs or the web UI. The runner's connection token and hub password/session hashes are private state. Prompts and projected output are stored on both hub and runner; protect state directories and backups.

Read/plan modes differ across providers and are not equivalent operating-system isolation. Interactive approval bridging is not implemented. Use dedicated runner accounts or containers for untrusted projects. Do not turn off provider permission checks to make a task pass.

Report a vulnerability privately to the repository maintainers using the repository's private vulnerability reporting feature when available. Include a minimal reproduction with synthetic data; never publish credentials or personal task history.
