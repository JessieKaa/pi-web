import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { buildChatRenderPlan } = await jiti.import("../lib/chat-render-plan.ts");
const chatSource = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const user = () => ({ role: "user", content: "work" });
const assistant = (content) => ({ role: "assistant", content });
const think = (value) => ({ type: "thinking", thinking: value });
const text = (value) => ({ type: "text", text: value });
const tool = () => ({ type: "toolCall", toolCallId: "call", toolName: "read", input: {} });
const plan = (messages) => buildChatRenderPlan({
  messages, entryIds: messages.map((_, index) => `entry-${index}`), isStreaming: false,
});
const allThinking = (items) => items.flatMap((item) => item.kind === "thinking"
  ? [item] : item.kind === "process" ? allThinking(item.children) : []);

test("renders contiguous completed thinking blocks through the extracted plan", () => {
  const result = plan([user(), assistant([think("first"), think("second")]), assistant([text("answer")])]);
  const groups = allThinking(result.items);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].segments.map((segment) => segment.block.thinking), ["first", "second"]);
  assert.deepEqual(groups[0].segments.map((segment) => segment.blockIndex), [0, 1]);
  assert.match(chatSource, /<ThinkingDetailsGroup segments=\{item\.segments\}/);
});

test("nests adjacent tool-related thinking without requiring a whole-turn hasToolProcess flag", () => {
  const result = plan([user(), assistant([think("inspect"), tool()]), assistant([text("answer")])]);
  const process = result.items.find((item) => item.kind === "process");
  assert.ok(process);
  assert.deepEqual(process.children.map((item) => item.kind), ["thinking", "message"]);
  assert.equal(process.children[0].segments[0].block.thinking, "inspect");
  assert.match(chatSource, /<ProcessDetailsGroup messageCount=\{item\.messageCount\}/);
});

test("pure thinking is independently displayed without a tool-process disclosure", () => {
  const result = plan([user(), assistant([think("isolated")]), assistant([text("answer")])]);
  assert.deepEqual(result.items.map((item) => item.kind), ["message", "thinking", "message"]);
  assert.equal(result.items[1].segments[0].block.thinking, "isolated");
});

test("thinking groups cannot cross non-assistant conversation anchors", () => {
  const result = plan([
    user(), assistant([think("before"), text("first answer")]),
    { role: "custom", customType: "extension", content: "continue" },
    assistant([think("after"), text("second answer")]),
  ]);
  const groups = allThinking(result.items);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map((group) => group.segments.map((segment) => segment.block.thinking)), [["before"], ["after"]]);
  const visibleCustom = result.items.find((item) => item.kind === "message" && item.sourceIndex === 2);
  assert.ok(visibleCustom, "extension continuation after a final answer remains a new visible anchor");
});

test("persisted process grouping remains independent of separate live-stream state", () => {
  const messages = [user(), assistant([think("inspect"), tool()]), assistant([text("answer")])];
  const persisted = plan(messages);
  const streaming = buildChatRenderPlan({
    messages, entryIds: messages.map((_, index) => `entry-${index}`), isStreaming: true,
  });
  assert.deepEqual(allThinking(streaming.items), allThinking(persisted.items));
  assert.deepEqual(streaming.items.map((item) => item.kind), persisted.items.map((item) => item.kind));
});
