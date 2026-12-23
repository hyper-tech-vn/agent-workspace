import test from "node:test";
import assert from "node:assert/strict";
import { turnPresentation, richBlocks, expandQueuedMessages } from "../public/chat-stream.js";

test("chat phase follows native status and the latest visible event", () => {
  const task = { status: "running" },
    rows = [];
  assert.equal(turnPresentation(task, rows).phase, "Thinking");
  rows.push({
    seq: 1,
    event: { type: "activity", text: "Running native command" },
  });
  assert.equal(turnPresentation(task, rows).phase, "Working");
  rows.push({ seq: 2, event: { type: "delta", text: "Hello" } });
  assert.equal(turnPresentation(task, rows).phase, "Responding");
  rows.push({ seq: 3, event: { type: "delta", text: " world" } });
  assert.equal(turnPresentation(task, rows).answer, "Hello world");
  rows.push({
    seq: 4,
    event: { type: "activity", text: "Testing the change" },
  });
  assert.equal(turnPresentation(task, rows).phase, "Working");
  rows.push({
    seq: 5,
    event: {
      type: "tool-result",
      tool: "command",
      exitCode: 0,
      text: "Tests passed",
    },
  });
  assert.equal(turnPresentation(task, rows).phase, "Thinking");
  assert.equal(
    turnPresentation(task, rows).activities.at(-1).detail,
    "Tests passed",
  );
  assert.equal(
    turnPresentation({ status: "waiting-approval" }, rows).phase,
    "Waiting for your approval",
  );
  assert.equal(turnPresentation({ status: "queued" }, rows).phase, "Queued");
  assert.equal(turnPresentation({ status: "completed" }, rows).running, false);
  assert.equal(
    turnPresentation({ status: "uncertain" }, rows).phase,
    "Interrupted · check checkpoint",
  );
});

test("reconnect snapshots derive the response without accumulating duplicate deltas", () => {
  const rows = [
    { seq: 1, event: { type: "delta", text: "draft" } },
    {
      seq: 2,
      event: { type: "message", replace: true, text: "Final response" },
    },
  ];
  const first = turnPresentation({ status: "completed" }, rows);
  assert.equal(first.answer, "Final response");
  assert.deepEqual(turnPresentation({ status: "completed" }, rows), first);
  assert.equal(rows.length, 2);
});

test("partial code fences remain readable and preserve blank lines as text", () => {
  const blocks = richBlocks(
    "Intro\n\n```js\n\nconst x = '<script>';\n\n```\n\nDone",
  );
  assert.deepEqual(blocks, [
    { type: "text", text: "Intro" },
    { type: "code", language: "js", text: "\nconst x = '<script>';\n" },
    { type: "text", text: "Done" },
  ]);
  assert.deepEqual(richBlocks("```html\n<img src=x onerror=alert(1)>"), [
    { type: "code", language: "html", text: "<img src=x onerror=alert(1)>" },
  ]);
});

test("response blocks separate headings and lists without requiring blank lines", () => {
  assert.deepEqual(
    richBlocks(
      "Intro\n## Kết quả\n- **Đã sửa**\n- [PR](https://example.test/pr)\n\n3. Kiểm thử\n4. Triển khai\n> Chưa deploy",
    ),
    [
      { type: "text", text: "Intro" },
      { type: "heading", level: 2, text: "Kết quả" },
      {
        type: "list",
        ordered: false,
        start: 1,
        items: ["**Đã sửa**", "[PR](https://example.test/pr)"],
      },
      {
        type: "list",
        ordered: true,
        start: 3,
        items: ["Kiểm thử", "Triển khai"],
      },
      { type: "quote", text: "Chưa deploy" },
    ],
  );
});

test("response tables parse alignment, inline content and uneven rows", () => {
  assert.deepEqual(
    richBlocks(
      "Intro\n| Tài nguyên | H1 | H2 |\n|---|---:|:---:|\n| **CPU** | 81% | `47%` |\n| RAM | 2.1 |\n| Disk | 21 | 26 | extra |\n\nDone",
    ),
    [
      { type: "text", text: "Intro" },
      {
        type: "table",
        headers: ["Tài nguyên", "H1", "H2"],
        align: ["left", "right", "center"],
        rows: [
          ["**CPU**", "81%", "`47%`"],
          ["RAM", "2.1", ""],
          ["Disk", "21", "26"],
        ],
      },
      { type: "text", text: "Done" },
    ],
  );
});

test("table pipes can be escaped; fences and incomplete separators remain text", () => {
  assert.deepEqual(richBlocks("Name | Value\n---|---\nA \\| B | `x\\|y`"), [
    {
      type: "table",
      headers: ["Name", "Value"],
      align: ["left", "left"],
      rows: [["A | B", "`x|y`"]],
    },
  ]);
  assert.equal(richBlocks("| A | B |\n| --- |")[0].type, "text");
  assert.equal(
    richBlocks("```text\n| A | B |\n| --- | --- |\n```")[0].type,
    "code",
  );
  const block = richBlocks("| A |\n| - |\n| <img src=x onerror=alert(1)> |")[0];
  assert.equal(block.rows[0][0], "<img src=x onerror=alert(1)>");
});

test("legacy Codex reconnects separate progress after tools without splitting streamed words", () => {
  const rows = [
    { type: "delta", text: "Checking" },
    { type: "delta", text: " the build." },
    { type: "tool-result", tool: "command", exitCode: 0 },
    { type: "delta", text: "Deploy" },
    { type: "delta", text: "ment succeeded." },
    { type: "approval-resolved" },
    { type: "delta", itemId: "known", text: "\n\nVerifying production." },
  ].map((event, index) => ({ seq: index + 1, event }));
  const { answer } = turnPresentation(
    { provider: "codex", status: "running" },
    rows,
  );
  assert.deepEqual(richBlocks(answer), [
    { type: "text", text: "Checking the build." },
    { type: "text", text: "Deployment succeeded." },
    { type: "text", text: "Verifying production." },
  ]);
});

test("confirmed queue messages use their own transcript bubbles and split subsequent replies", () => {
  const events = [
    { seq: 1, event: { type: "message", text: "First reply" } },
    { seq: 2, event: { type: "queued-user-message", id: "queued", text: "Follow-up" } },
    { seq: 3, event: { type: "delta", text: "Second reply" } },
    { seq: 4, event: { type: "queued-user-message", id: "queued", text: "Follow-up" } },
  ];
  const segments = expandQueuedMessages({ task: { id: "run", status: "running", prompt: "First request" }, events });
  assert.deepEqual(segments.map((entry) => entry.task.prompt), ["First request", "Follow-up"]);
  assert.deepEqual(segments.map((entry) => turnPresentation(entry.task, entry.events).answer), ["First reply", "Second reply"]);
  assert.equal(segments[0].segmentEnded, true);
  assert.equal(segments[1].task.status, "running");
});
