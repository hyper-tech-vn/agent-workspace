# Shared browser QA

One QA pod holds Chromium and Playwright for the runner pool. The provider runs
the app from the task worktree. The QA pod receives a short UI plan and returns
a PNG to the runner, which publishes it to the current Brain conversation.
The browser starts from a clean context every time. A capture cannot inspect an
arbitrary URL, another task's preview, or the owner's authenticated Browser H2
profile. The fixture path is separate from the ERP daily verification workflow.

Configure the coordinator with `RUNNER_QA_SERVICE=workspace-qa.brain-qa.svc:8080`
for the Hypertech overlay. Its workers receive `QA_PREVIEW_HOST` from their
Kubernetes pod address. Use one port from 4100 to 4199 for the app preview.
The service derives the origin from the connecting worker's address and that
port. Apply network policies in both namespaces before enabling the runner
configuration. The service endpoint stays private. Use approved fixtures and
QA data in the preview.

For example, use the app's actual readiness path and start it with:

```sh
with-preview "http://$QA_PREVIEW_HOST:4173/health" \
  ./node_modules/.bin/next dev --hostname "$QA_PREVIEW_HOST" --port 4173 \
  -- workspace-qa qa-plan.json workspace-preview.png
```

Use a plan like this:

```json
{
  "path": "/",
  "width": 1280,
  "height": 720,
  "steps": [
    { "action": "visible", "selector": "h1" },
    { "action": "click", "selector": "button[data-open]" },
    { "action": "text", "selector": "[role=dialog]", "value": "Settings" }
  ]
}
```

`fill` uses the same `selector` and `value` fields. Selectors are Playwright
locators. Use a new output filename for each capture and publish it with
`publish_artifact` when the user needs an image. `with-preview` stops the app
when the capture finishes or is cancelled. The QA server handles one
browser session at a time and returns a bounded retry response while busy.

Build the runner with `--build-arg RUNNER_EMBED_CHROMIUM=0` after shared QA is
enabled. Existing runner profiles continue to use the embedded browser when
the coordinator has no QA service configuration. Keep a browser-capable runner
image available when reverting both the QA endpoint and the runner profile.
