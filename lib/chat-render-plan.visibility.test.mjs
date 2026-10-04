import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { buildChatRenderPlan, getAssistantMessageOverride } = await jiti.import("./chat-render-plan.ts");
const { hasFinalAssistantAnswer } = await jiti.import("./chat-segment-boundary.ts");

const text = (text) => ({ type: "text", text });
const thinking = (thinking) => ({ type: "thinking", thinking });
const tool = (id) => ({ type: "toolCall", toolCallId: id, toolName: "write", input: { path: `${id}.ts`, content: "ok" } });
const user = (content = "inspect") => ({ role: "user", content });
const assistant = (content, extra = {}) => ({ role: "assistant", provider: "test", model: "test", content, ...extra });
const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const image = { type: "image", source: { type: "url", url: "https://example.test/a.png" } };

function build(messages, options = {}) {
  return buildChatRenderPlan({ messages, entryIds: messages.map((_, index) => `e-${index}`), isStreaming: false, ...options });
}

function allItems(items) {
  return items.flatMap((item) => item.kind === "process" ? [item, ...allItems(item.children)] : [item]);
}

function displayedBlocks(items, messages) {
  return items.flatMap((item) => {
    if (item.kind === "process") return displayedBlocks(item.children, messages);
    if (item.kind === "thinking") return item.segments.map((segment) => segment.block);
    const message = messages[item.sourceIndex];
    return message.role === "assistant" ? item.assistantBlocks ?? message.content : [];
  });
}

function override(item, messages) {
  return getAssistantMessageOverride(messages[item.sourceIndex], item.assistantBlocks, item.omitUsage, item.omitStatus, item.assistantBlockIndices);
}

function topText(plan, messages) {
  return plan.items.flatMap((item) => item.kind === "message" && messages[item.sourceIndex].role === "assistant"
    ? (item.assistantBlocks ?? messages[item.sourceIndex].content).filter((block) => block.type === "text").map((block) => block.text)
    : []);
}

test("keeps every narrative block at the top level and preserves trailing-thinking order", () => {
  const blocks = [thinking("plan"), text("before"), tool("first"), thinking("verify"), text("middle"), image, tool("second"), text("final"), thinking("tail")];
  const messages = [user(), assistant(blocks, { usage })];
  const plan = build(messages);
  assert.deepEqual(topText(plan, messages), ["before", "middle", "final"]);
  assert.deepEqual(displayedBlocks(plan.items, messages), blocks);
  assert(plan.items.some((item) => item.kind === "message" && item.assistantBlocks?.includes(image)));
  for (const process of plan.items.filter((item) => item.kind === "process")) {
    assert(displayedBlocks(process.children, messages).every((block) => block.type !== "text" && block.type !== "image"));
  }
  const owned = allItems(plan.items).filter((item) => item.kind === "message" && item.sourceIndex === 1).map((item) => override(item, messages));
  assert.equal(owned.filter((item) => item.usage).length, 1);
});

test("keeps standalone progress narrative visible after later tool messages and final responses arrive", () => {
  const messages = [user(), assistant([tool("first")]), assistant([text("progress")]), assistant([thinking("follow-up"), tool("second")])];
  const live = build(messages, { isStreaming: true });
  const settled = build([...messages, assistant([text("finished")])]);
  assert.deepEqual(topText(live, messages), ["progress"]);
  assert.deepEqual(topText(settled, [...messages, assistant([text("finished")])]), ["progress", "finished"]);
  const progress = (plan) => plan.items.find((item) => item.kind === "message" && item.sourceIndex === 2);
  assert.equal(progress(live).entryKey, progress(settled).entryKey);
  assert.equal(progress(live).keyPrefix, progress(settled).keyPrefix);
});

test("collects whole-turn tool calls after the selected final answer without duplicating their content", () => {
  const blocks = [text("continuing"), tool("late")];
  const messages = [user(), assistant([text("answer")]), assistant(blocks)];
  const plan = build(messages);
  assert.deepEqual(displayedBlocks(plan.items, messages), [messages[1].content[0], ...blocks]);
  const final = plan.items.find((item) => item.kind === "message" && item.turnContent);
  assert(final.turnContent.includes(blocks[1]));
  assert.equal(plan.items.filter((item) => item.kind === "process").reduce((count, item) => count + item.toolCallCount, 0), 1);
});

test("preserves errors and stopped metadata for empty and thinking-only sources before recovery", () => {
  const messages = [
    user(),
    assistant([], { stopReason: "error", errorMessage: "first failed", usage }),
    assistant([thinking("interrupted")], { stopReason: "aborted", usage }),
    assistant([text("recovered")], { usage }),
  ];
  const plan = build(messages);
  for (const sourceIndex of [1, 2, 3]) {
    const fragments = allItems(plan.items).filter((item) => item.kind === "message" && item.sourceIndex === sourceIndex);
    const views = fragments.map((item) => override(item, messages));
    assert.equal(views.filter((item) => item.usage).length, 1, `usage owner for source ${sourceIndex}`);
    if (sourceIndex < 3) {
      const top = plan.items.filter((item) => item.kind === "message" && item.sourceIndex === sourceIndex).map((item) => override(item, messages));
      assert.equal(top.filter((item) => item.stopReason === messages[sourceIndex].stopReason).length, 1);
    }
  }
});

test("propagates incomplete-history status across each process separated by visible narrative", () => {
  const blocks = [tool("first"), text("progress"), tool("second"), text("answer")];
  const messages = [assistant(blocks)];
  const plan = build(messages, { historyHasMore: true, headAnchored: false });
  const processes = plan.items.filter((item) => item.kind === "process");
  assert.equal(processes.length, 2);
  assert(processes.every((item) => item.partial === true));
  assert(plan.items.every((item) => item.kind !== "message" || item.turnContent === undefined));
  assert.deepEqual(topText(plan, messages), ["progress", "answer"]);
});

test("shared mounted wrappers provide one ref owner for each source message", () => {
  const messages = [user(), assistant([thinking("think")]), assistant([tool("first")]), assistant([text("done")])];
  const plan = build(messages);
  const owners = plan.items.flatMap((item) => (item.refIndices ?? (item.refIndex === undefined ? [] : [item.refIndex])));
  assert.deepEqual([...owners].sort((a, b) => a - b), [0, 1, 2, 3]);
  assert.equal(new Set(owners).size, owners.length);
  const wrapper = plan.items.find((item) => item.kind === "process");
  assert.deepEqual(wrapper.refIndices, [1, 2]);
});

test("uses original block ordinals rather than repeated source indexOf searches", () => {
  const blocks = Array.from({ length: 1000 }, (_, index) => index % 2 ? tool(`call-${index}`) : text(`text-${index}`));
  Object.defineProperty(blocks, "indexOf", { value() { throw new Error("source indexOf must not run"); } });
  const messages = [user(), assistant(blocks)];
  const plan = build(messages);
  for (const item of allItems(plan.items)) {
    if (item.kind !== "message" || messages[item.sourceIndex].role !== "assistant") continue;
    assert.equal(item.assistantBlocks.length, item.assistantBlockIndices.length);
    item.assistantBlockIndices.forEach((index, offset) => assert.equal(blocks[index], item.assistantBlocks[offset]));
    const first = override(item, messages);
    assert.equal(first, override(item, messages));
  }
  assert.equal(topText(plan, messages).length, 500);
});

test("isolates status-suppressed cache entries while retaining the immutable source timestamp", () => {
  const source = assistant([text("partial")], { stopReason: "error", errorMessage: "failed", timestamp: 2000, usage });
  const suppressed = getAssistantMessageOverride(source, source.content, false, true, [0]);
  const full = getAssistantMessageOverride(source, source.content, false, false, [0]);
  assert.equal(suppressed.stopReason, undefined);
  assert.equal(suppressed.errorMessage, undefined);
  assert.equal(suppressed.timestamp, 2000);
  assert.equal(source.stopReason, "error");
  assert.equal(full.stopReason, "error");
  assert.notEqual(suppressed, full);
  assert.equal(suppressed, getAssistantMessageOverride(source, source.content, false, true, [0]));
});

test("keeps visible pre-tool narrative separate from final-answer and server-anchor semantics", () => {
  assert.equal(hasFinalAssistantAnswer(assistant([text("working"), tool("first")])), false);
  const messages = [user(), assistant([text("working"), tool("first")])];
  assert.deepEqual(topText(build(messages), messages), ["working"]);
});

test("aligns a source ref with the legacy answer after interior thinking", () => {
  const blocks = [text("first heading"), thinking("interior"), text("answer heading"), thinking("trailing")];
  const messages = [user(), assistant(blocks)];
  const plan = build(messages);
  const owner = plan.items.find((item) => item.kind === "message" && item.refIndices?.includes(1));
  assert.deepEqual(owner.assistantBlockIndices, [2]);
  assert.deepEqual(displayedBlocks(plan.items, messages), blocks);
});

test("preserves a direct bash execution after an answer and between assistant sources", () => {
  const bash = { role: "bashExecution", command: "echo fixture", output: "fixture", exitCode: 0, timestamp: 2500 };
  const messages = [user(), assistant([tool("first")]), assistant([text("answer")]), bash, assistant([tool("after-bash")])];
  const plan = build(messages);
  const bashItem = plan.items.find((item) => item.kind === "message" && item.sourceIndex === 3);
  assert(bashItem);
  assert.equal(messages[bashItem.sourceIndex], bash);
  const index = plan.items.indexOf(bashItem);
  assert.equal(plan.items[index - 1].sourceIndex, 2);
  assert.equal(plan.items[index + 1].kind, "process");
});

test("reports the error of a tool source even when its status owner is visible narrative", () => {
  const messages = [user(), assistant([text("partial"), tool("failed")], { stopReason: "error", errorMessage: "failed call" })];
  const plan = build(messages);
  assert.equal(plan.items.find((item) => item.kind === "process").hasError, true);
  const views = allItems(plan.items).filter((item) => item.kind === "message" && item.sourceIndex === 1).map((item) => override(item, messages));
  assert.equal(views.filter((item) => item.stopReason === "error").length, 1);
});

test("empty or filtered-empty sources preserve uninterrupted process grouping", () => {
  for (const content of [[], [thinking("")]]) {
    const messages = [user(), assistant([tool("first")]), assistant(content), assistant([tool("second")]), assistant([text("done")])];
    const plan = build(messages);
    const processes = plan.items.filter((item) => item.kind === "process");
    assert.equal(processes.length, 1);
    assert.equal(processes[0].toolCallCount, 2);
    assert.equal(processes[0].messageCount, 2);
    assert.equal(plan.items.some((item) => item.kind === "message" && item.sourceIndex === 2), false);
    assert.deepEqual(topText(plan, messages), ["done"]);
  }
});

test("ordinal-less cloned subsets never share an invalid -1 cache identity", () => {
  const source = assistant([text("one"), tool("between"), text("two")]);
  const one = getAssistantMessageOverride(source, [{ ...source.content[0] }], true);
  const two = getAssistantMessageOverride(source, [{ ...source.content[2] }], true);
  assert.equal(one.content[0].text, "one");
  assert.equal(two.content[0].text, "two");
  assert.notEqual(one, two);
});
