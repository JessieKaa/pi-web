import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  hasFinalAssistantAnswer,
  isConversationGroupAnchor,
  isConversationSegmentAnchor,
} = await jiti.import("./chat-segment-boundary.ts");

const user = (content = "hi") => ({ role: "user", content });
const assistant = (content) => ({ role: "assistant", content });
const toolResult = { role: "toolResult", toolCallId: "t1", content: "ok" };
const text = (value) => ({ type: "text", text: value });
const thinking = (value) => ({ type: "thinking", thinking: value });
const toolCall = { type: "toolCall", toolCallId: "c1", toolName: "bash", input: {} };
const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } };
const custom = (customType) => ({ role: "custom", customType, content: "ui" });

test("user turns and compaction summaries are group anchors", () => {
  assert.equal(isConversationGroupAnchor(user()), true);
  assert.equal(isConversationGroupAnchor(custom("compaction")), true);
  assert.equal(isConversationGroupAnchor(custom("extension-ui")), false);
  assert.equal(isConversationGroupAnchor(assistant([text("a")])), false);
  assert.equal(isConversationGroupAnchor(toolResult), false);
  assert.equal(isConversationGroupAnchor(undefined), false);
});

test("segment anchors match the render-plan boundary semantics", () => {
  assert.equal(isConversationSegmentAnchor([user()], 0), true);
  assert.equal(isConversationSegmentAnchor([assistant([text("a")])], 0), false);
  assert.equal(isConversationSegmentAnchor([toolResult], 0), false);

  const afterAnswer = [user(), assistant([text("done")]), custom("extension-ui")];
  assert.equal(isConversationSegmentAnchor(afterAnswer, 2), true);

  const afterImage = [assistant([image]), custom("extension-ui")];
  assert.equal(isConversationSegmentAnchor(afterImage, 1), true);

  const afterThinking = [assistant([thinking("hmm")]), custom("extension-ui")];
  assert.equal(isConversationSegmentAnchor(afterThinking, 1), false);

  const afterToolCall = [assistant([toolCall]), custom("extension-ui")];
  assert.equal(isConversationSegmentAnchor(afterToolCall, 1), false);

  // A custom entry at index 0 has no preceding answer to anchor on.
  assert.equal(isConversationSegmentAnchor([custom("extension-ui")], 0), false);
  // A custom entry after a user turn is not an anchor either.
  assert.equal(isConversationSegmentAnchor([user(), custom("extension-ui")], 1), false);
});

test("hasFinalAssistantAnswer requires a non-empty trailing text or image", () => {
  assert.equal(hasFinalAssistantAnswer(assistant([text("done")])), true);
  assert.equal(hasFinalAssistantAnswer(assistant([toolCall, text("done")])), true);
  assert.equal(hasFinalAssistantAnswer(assistant([image])), true);
  assert.equal(hasFinalAssistantAnswer(assistant([text("   ")])), false);
  assert.equal(hasFinalAssistantAnswer(assistant([thinking("hmm")])), false);
  // Text followed by more tool calls is process output, not the final answer.
  assert.equal(hasFinalAssistantAnswer(assistant([text("done"), toolCall])), false);
  assert.equal(hasFinalAssistantAnswer(user()), false);
  assert.equal(hasFinalAssistantAnswer(undefined), false);
});
