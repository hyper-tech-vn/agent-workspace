import test from "node:test";
import assert from "node:assert/strict";
import { conversations, conversationTitle } from "../public/conversations.js";

test("provider-only titles fall back to the conversation content", () => {
  assert.equal(
    conversationTitle(
      { displayTitle: "Codex", prompt: "  Xem đơn hàng\ncho Seller " },
      { displayTitle: "Sol", prompt: "Tiếp tục" },
    ),
    "Xem đơn hàng cho Seller",
  );
  assert.equal(
    conversationTitle({
      displayTitle: "Báo cáo tháng 12",
      prompt: "Long prompt",
    }),
    "Báo cáo tháng 12",
  );
});
test("continuations stay together, use the original subject and sort by latest activity", () => {
  const tasks = [
    { id: "first", prompt: "Đơn hàng của Seller", created: 1 },
    { id: "other", prompt: "Kiểm tra dung lượng", created: 4 },
    {
      id: "latest",
      previous: "first",
      prompt: "Tiếp tục kiểm thử",
      created: 5,
    },
  ];
  const chats = conversations(tasks);
  assert.deepEqual(
    chats.map((c) => c.task.id),
    ["latest", "other"],
  );
  assert.equal(
    conversationTitle(chats[0].root, chats[0].task),
    "Đơn hàng của Seller",
  );
  assert.equal(chats[0].ids.has("first"), true);
});
test("missing history and empty titles remain usable without exposing a provider as title", () => {
  assert.equal(
    conversations([
      {
        id: "current",
        previous: "not-loaded",
        prompt: "Export Excel",
        created: 2,
      },
    ]).length,
    1,
  );
  assert.equal(conversationTitle({ prompt: "codex" }), "Untitled conversation");
});
