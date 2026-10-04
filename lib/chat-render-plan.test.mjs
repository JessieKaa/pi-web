import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { buildChatRenderPlan, getAssistantMessageOverride } = await jiti.import("./chat-render-plan.ts");

const user = (content = "do the work") => ({ role: "user", content });
const assistant = (content, extra = {}) => ({
  role: "assistant",
  provider: "test",
  model: "test",
  content,
  ...extra,
});
const tool = (id = "call-1") => ({ type: "toolCall", toolCallId: id, toolName: "write", input: { path: "src/a.ts", content: "x" } });
const text = (value) => ({ type: "text", text: value });
const thinking = (value) => ({ type: "thinking", thinking: value });

function plan(messages, options = {}) {
  return buildChatRenderPlan({
    messages,
    entryIds: messages.map((_, index) => `entry-${index}`),
    isStreaming: false,
    sessionId: "session-1",
    ...options,
  });
}

test("describes a completed tool turn without React nodes or tool result input", () => {
  const messages = [
    user(),
    assistant([thinking("inspect"), tool()], { timestamp: 1_000 }),
    assistant([text("Done")], { timestamp: 2_000 }),
  ];
  const result = plan(messages);

  assert.deepEqual(result.items.map((item) => item.kind), ["message", "process", "message"]);
  const process = result.items[1];
  assert.equal(process.kind, "process");
  assert.equal(process.toolCallCount, 1);
  assert.equal(process.messageCount, 1);
  assert.deepEqual(process.children.map((item) => item.kind), ["thinking", "message"]);

  const answer = result.items[2];
  assert.equal(answer.kind, "message");
  assert.deepEqual(answer.assistantBlocks, [text("Done")]);
  assert.deepEqual(answer.turnContent, [thinking("inspect"), tool(), text("Done")]);
  assert.equal(JSON.stringify(result).includes("toolResults"), false);
});

test("folds a transcript page that begins mid-turn and labels its loaded prefix", () => {
  const suffix = [
    { role: "toolResult", toolCallId: "earlier", content: [text("ok")] },
    assistant([thinking("inspect"), tool("tail")]),
    { role: "toolResult", toolCallId: "tail", content: [text("done")] },
    assistant([text("Final answer")]),
  ];
  const suffixIds = ["result-earlier", "tool-tail", "result-tail", "answer"];
  const partial = plan(suffix, { historyHasMore: true, entryIds: suffixIds });
  assert.deepEqual(partial.items.map((item) => item.kind), ["process", "message"]);
  const group = partial.items[0];
  assert.equal(group.kind, "process");
  assert.equal(group.partial, true);
  assert.equal(group.toolCallCount, 1);
  assert.deepEqual(group.children.map((item) => item.kind), ["thinking", "message"]);
  assert.equal(partial.items[1].assistantBlocks[0].text, "Final answer");
  assert.equal(partial.items[1].turnContent, undefined, "incomplete turns must not claim a whole-turn file list");

  const anchored = plan([user(), assistant([tool("earlier")]), ...suffix], {
    historyHasMore: true,
    entryIds: ["user", "tool-earlier", ...suffixIds],
  });
  const complete = anchored.items[1];
  assert.equal(complete.kind, "process");
  assert.equal(complete.partial, undefined);
  assert.equal(complete.toolCallCount, 2);
  assert.equal(complete.key, group.key, "an older page must not remount an expanded process group");
  assert.equal(anchored.items.at(-1).entryKey, partial.items.at(-1).entryKey);
  assert.deepEqual(anchored.items.at(-1).turnContent.map((block) => block.type), ["toolCall", "thinking", "toolCall", "text"]);
});

test("a custom page head stays visible when its prior final answer is on an older page", () => {
  const result = plan([
    { role: "custom", customType: "extension", content: "resume" },
    assistant([tool()]),
    assistant([text("Done")]),
  ], { historyHasMore: true, headAnchored: true });
  assert.deepEqual(result.items.map((item) => item.kind), ["message", "process", "message"]);
  assert.equal(result.items[0].sourceIndex, 0);
  assert.equal(result.items[1].partial, undefined);
});

test("a capped custom page head stays visible while its following tool work is partial", () => {
  const result = plan([
    { role: "custom", customType: "extension", content: "mid-turn card" },
    assistant([tool()]),
    assistant([text("Done")]),
  ], { historyHasMore: true, headAnchored: false });
  assert.deepEqual(result.items.map((item) => item.kind), ["message", "process", "message"]);
  assert.equal(result.items[0].sourceIndex, 0);
  assert.equal(result.items[1].partial, true);
  assert.equal(result.items[2].turnContent, undefined);
});

test("source entry keys remain stable when earlier transcript pages are prepended", () => {
  const suffix = [assistant([tool()]), assistant([text("Done")])];
  const a = plan(suffix, { entryIds: ["stable-tool", "stable-answer"] });
  const b = plan([user(), ...suffix], { entryIds: ["new-user", "stable-tool", "stable-answer"] });
  assert.equal(a.items[0].children[0].entryKey, b.items[1].children[0].entryKey);
  assert.equal(a.items[0].key, b.items[1].key);
  assert.equal(a.items[1].entryKey, b.items[2].entryKey);
});

test("does not mark a complete transcript's unanchored prefix as partial", () => {
  const result = plan([assistant([tool()]), assistant([text("Done")])]);
  assert.deepEqual(result.items.map((item) => item.kind), ["process", "message"]);
  assert.equal(result.items[0].partial, undefined);
});

test("a capped window with only tool work still starts collapsed", () => {
  const result = plan([assistant([thinking("plan"), tool()])], { historyHasMore: true });
  assert.deepEqual(result.items.map((item) => item.kind), ["process"]);
  assert.equal(result.items[0].partial, true);
});

test("keeps persisted process and nested-thinking topology stable while a separate assistant response streams", () => {
  const messages = [
    user(),
    assistant([thinking("inspect"), thinking("plan"), tool()]),
  ];
  const settled = plan(messages);
  const streaming = plan(messages, { isStreaming: true });
  const settledProcess = settled.items[1];
  const streamingProcess = streaming.items[1];

  assert.deepEqual(settled.items.map((item) => item.kind), ["message", "process"]);
  assert.deepEqual(streaming.items.map((item) => item.kind), ["message", "process"]);
  assert.equal(settledProcess.kind, "process");
  assert.equal(streamingProcess.kind, "process");
  if (settledProcess.kind !== "process" || streamingProcess.kind !== "process") return;
  assert.equal(settledProcess.key, streamingProcess.key);
  assert.deepEqual(settledProcess.children.map((item) => item.kind), ["thinking", "message"]);
  assert.deepEqual(streamingProcess.children.map((item) => item.kind), ["thinking", "message"]);
  const settledThinking = settledProcess.children[0];
  const streamingThinking = streamingProcess.children[0];
  assert.equal(settledThinking.kind, "thinking");
  assert.equal(streamingThinking.kind, "thinking");
  if (settledThinking.kind !== "thinking" || streamingThinking.kind !== "thinking") return;
  assert.equal(settledThinking.key, streamingThinking.key);
  assert.equal(settledThinking.segments.length, 2);
  assert.equal(streamingThinking.segments.length, 2);
});

test("keeps the final persisted assistant timestamp hidden while a separate response streams", () => {
  const result = plan([user(), assistant([text("still writing")])], { isStreaming: true });
  const tail = result.items.at(-1);

  assert.equal(tail?.kind, "message");
  if (tail?.kind !== "message") return;
  assert.equal(tail.showTimestamp, false);
});

test("uses compaction and extension continuation messages as independent anchors", () => {
  const messages = [
    { role: "custom", customType: "compaction", content: "summary" },
    assistant([tool("first")]),
    assistant([text("first answer")]),
    { role: "custom", customType: "extension", content: "continue" },
    assistant([tool("second")]),
    assistant([text("second answer")]),
  ];
  const result = plan(messages);

  assert.deepEqual(result.items.map((item) => item.kind), ["message", "process", "message", "message", "process", "message"]);
  assert.equal(result.items[0].kind, "message");
  assert.equal(result.items[3].kind, "message");
  assert.equal(result.items[0].sourceIndex, 0);
  assert.equal(result.items[3].sourceIndex, 3);
});

test("retains source visible-message ordinals for minimap refs through grouping", () => {
  const messages = [
    user(),
    assistant([tool()]),
    { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "ok" }] },
    assistant([text("Done")]),
  ];
  const result = plan(messages);
  const [prompt, process, answer] = result.items;

  assert.equal(prompt.kind, "message");
  assert.equal(prompt.refIndex, 0);
  assert.equal(process.kind, "process");
  assert.equal(process.refIndex, 1);
  assert.equal(answer.kind, "message");
  assert.equal(answer.refIndex, 2);
  assert.equal(result.lastUserMessageIndex, 0);
});

test("caches filtered assistant overrides by entry and content ordinals", () => {
  const message = assistant([thinking("reason"), tool(), text("answer")], { usage: { input: 1 } });
  const first = getAssistantMessageOverride(message, [message.content[1]], true);
  const second = getAssistantMessageOverride(message, [message.content[1]], true);
  const answer = getAssistantMessageOverride(message, [message.content[2]], false);

  assert.equal(first, second);
  assert.notEqual(first, answer);
  assert.equal(first.usage, undefined);
  assert.deepEqual(answer.content, [text("answer")]);
});

function flattenedAssistantBlocks(result, sourceIndex) {
  return result.items.flatMap((item) => item.kind === "process" ? item.children : [item])
    .flatMap((item) => item.kind === "thinking"
      ? item.segments.filter((segment) => segment.messageIndex === sourceIndex).map((segment) => segment.block)
      : item.sourceIndex === sourceIndex ? item.assistantBlocks ?? [] : []);
}

function refOwners(result) {
  return result.items.flatMap((item) => (item.refIndices ?? (item.refIndex === undefined ? [] : [item.refIndex]))
    .map((ordinal) => [ordinal, item]));
}

test("all assistant prose stays outside folds and trailing thinking retains original order", () => {
  const blocks = [text("before"), tool("a"), text("between"), tool("b"), text("final"), thinking("tail")];
  const result = plan([user(), assistant(blocks)]);
  assert.deepEqual(result.items.map((item) => item.kind), ["message", "message", "process", "message", "process", "message", "thinking"]);
  assert.deepEqual(flattenedAssistantBlocks(result, 1), blocks);
  const prose = result.items.filter((item) => item.kind === "message" && item.sourceIndex === 1);
  assert.deepEqual(prose.map((item) => item.assistantBlockIndices), [[0], [2], [4]]);
  assert.equal(prose.filter((item) => !item.omitUsage).length, 1);
  assert.equal(prose.filter((item) => !item.omitStatus).length, 1);
  assert.equal(prose.at(-1).turnContent.length, blocks.length);
  assert.equal(refOwners(result).find(([ordinal]) => ordinal === 1)[1], prose.at(-1));
});

test("selected final collects complete segment including folded tail exactly once", () => {
  const messages = [user(), assistant([tool("a"), text("done"), thinking("check")]), assistant([tool("tail")])];
  const result = plan(messages);
  assert.deepEqual(result.items.map((item) => item.kind), ["message", "process", "message", "process"]);
  assert.deepEqual(flattenedAssistantBlocks(result, 1), messages[1].content);
  assert.deepEqual(flattenedAssistantBlocks(result, 2), messages[2].content);
  const answer = result.items[2];
  assert.deepEqual(answer.turnContent, [...messages[1].content, ...messages[2].content]);
  assert.equal(result.items.filter((item) => item.turnContent).length, 1);
});

test("partial marks every split process until a real anchor", () => {
  const result = plan([assistant([tool("a"), text("middle"), tool("b")]), user("next"), assistant([tool("c")])], { historyHasMore: true });
  assert.deepEqual(result.items.filter((item) => item.kind === "process").map((item) => item.partial), [true, true, undefined]);
  assert.equal(result.items.some((item) => item.turnContent), false);
});

test("empty and thinking-only metadata receive a visible status owner", () => {
  for (const content of [[], [thinking("reason")], [thinking(" ")]]) {
    for (const extra of [{ stopReason: "error" }, { stopReason: "aborted" }, { usage: { input: 1 } }]) {
      const result = plan([user(), assistant(content, { ...extra, timestamp: 100 })]);
      const statuses = result.items.filter((item) => item.kind === "message" && item.sourceIndex === 1);
      assert.equal(statuses.length, 1);
      assert.deepEqual(statuses[0].assistantBlocks, []);
      assert.equal(statuses[0].omitStatus, false);
      assert.equal(statuses[0].omitUsage, false);
      assert.equal(refOwners(result).filter(([ordinal]) => ordinal === 1).length, 1);
    }
  }
});

test("shared outer wrapper owns each source ordinal once, never folded children", () => {
  const result = plan([user(), assistant([thinking("a"), tool("a"), thinking("b"), tool("b")]), assistant([tool("c")]), assistant([text("done")])]);
  const process = result.items[1];
  assert.equal(process.kind, "process");
  assert.deepEqual(process.refIndices, [1, 2]);
  assert.equal(process.refIndex, 1);
  assert.equal(process.messageCount, 2);
  assert.equal(process.toolCallCount, 3);
  assert.equal(process.children.some((item) => item.refIndex !== undefined || item.refIndices?.length), false);
  assert.deepEqual(refOwners(result).map(([ordinal]) => ordinal), [0, 1, 2, 3]);
});

test("every source ref follows its own final preview, not the whole-turn final selection", () => {
  const result = plan([user(), assistant([tool("a"), text("first answer"), thinking("tail")]), assistant([text("last answer")])]);
  const first = result.items.find((item) => item.kind === "message" && item.sourceIndex === 1);
  assert.equal(first.refIndex, 1);
  assert.equal(first.turnContent, undefined);
  assert.equal(first.omitUsage, false);
  assert.deepEqual(flattenedAssistantBlocks(result, 1).map((block) => block.type), ["toolCall", "text", "thinking"]);
});

test("override policies include status and explicit original ordinals without searching", () => {
  const block = text("repeat");
  const source = assistant([block, block], { usage: { input: 1 }, stopReason: "error", errorMessage: "failed", timestamp: 123 });
  source.content.indexOf = () => { throw new Error("must not search when ordinals supplied"); };
  const hidden = getAssistantMessageOverride(source, [block], true, true, [1]);
  assert.equal(hidden.stopReason, undefined);
  assert.equal(hidden.errorMessage, undefined);
  assert.equal(hidden.timestamp, 123);
  assert.equal(hidden.usage, undefined);
  assert.equal(source.stopReason, "error");
  assert.equal(hidden, getAssistantMessageOverride(source, [block], true, true, [1]));
  assert.notEqual(hidden, getAssistantMessageOverride(source, [block], true, false, [1]));
  assert.notEqual(hidden, getAssistantMessageOverride(source, [block], true, true, [0]));
});

test("isolated thinking stays a Thinking item even when other runs have tools", () => {
  const result = plan([user(), assistant([thinking("alone"), text("body"), tool("a"), thinking("nested"), text("final"), thinking("tail")])]);
  assert.deepEqual(result.items.map((item) => item.kind), ["message", "thinking", "message", "process", "message", "thinking"]);
  assert.deepEqual(result.items[3].children.map((item) => item.kind), ["message", "thinking"]);
  assert.equal(result.items[3].messageCount, 1);
});

test("shared standalone thinking wrapper owns all thinking-only source ordinals", () => {
  const result = plan([user(), assistant([thinking("one")]), assistant([thinking("two")]), assistant([text("done")])]);
  assert.deepEqual(result.items.map((item) => item.kind), ["message", "thinking", "message"]);
  assert.deepEqual(result.items[1].refIndices, [1, 2]);
  assert.equal(result.items[1].refIndex, 1);
  assert.deepEqual(result.items[1].segments.map((segment) => segment.blockIndex), [0, 0]);
});

test("body keys do not change when a newer final source or older history is added", () => {
  const source = assistant([tool("a"), text("answer"), thinking("tail")]);
  const before = plan([source], { entryIds: ["stable"], historyHasMore: true });
  const after = plan([user(), source, assistant([text("new final")])], { entryIds: ["older", "stable", "newer"] });
  const getBody = (result) => result.items.find((item) => item.kind === "message" && item.entryKey === "stable");
  assert.equal(getBody(before).keyPrefix, getBody(after).keyPrefix);
  assert.deepEqual(getBody(before).assistantBlockIndices, [1]);
  assert.equal(getBody(before).turnContent, undefined);
  assert.equal(getBody(after).turnContent, undefined);
});

test("the final visible run owns the preview ref after interior thinking bounds the legacy answer", () => {
  const result = plan([user(), assistant([text("intro"), tool(), text("preview start"), thinking("check"), text("answer end")])]);
  const rows = result.items.filter((item) => item.kind === "message" && item.sourceIndex === 1);
  assert.deepEqual(rows.map((item) => item.refIndex), [undefined, undefined, 1]);
  assert.deepEqual(rows.map((item) => item.omitUsage), [true, true, false]);
  assert.deepEqual(rows.map((item) => item.showTimestamp), [false, false, true]);
  assert.equal(rows.at(-1).turnContent.length, 5);
});

test("tool-only metadata is emitted only on the last tool slice", () => {
  const source = assistant([tool("one"), thinking("middle"), tool("two"), thinking("tail")], { usage: { input: 1 }, timestamp: 123 });
  const result = plan([user(), source]);
  const tools = result.items[1].children.filter((item) => item.kind === "message");
  assert.deepEqual(tools.map((item) => item.omitUsage), [true, false]);
  assert.deepEqual(tools.map((item) => item.omitStatus), [true, false]);
  assert.deepEqual(tools.map((item) => item.showTimestamp), [false, true]);
  assert.deepEqual(result.items[1].refIndices, [1]);
});

test("display traversal never searches content identity, even with repeated block objects", () => {
  const repeated = text("repeat");
  const source = assistant([thinking(" "), repeated, tool(), repeated, thinking("tail")]);
  source.content.indexOf = () => { throw new Error("unexpected indexOf"); };
  const result = plan([user(), source]);
  const rows = result.items.filter((item) => item.kind === "message" && item.sourceIndex === 1);
  assert.deepEqual(rows.map((item) => item.assistantBlockIndices), [[1], [3]]);
  assert.deepEqual(result.items.at(-1).segments.map((segment) => segment.blockIndex), [4]);
});

test("varied assistant block orders keep every displayed block exactly once and one source ref", () => {
  const factories = [() => text("body"), () => ({ type: "image", source: { type: "url", url: "image" } }), () => tool(), () => thinking("reason")];
  for (let permutation = 0; permutation < 256; permutation++) {
    const content = Array.from({ length: 4 }, (_, index) => factories[(permutation >> (index * 2)) & 3]());
    const result = plan([user(), assistant(content, { usage: { input: 1 }, stopReason: "error", errorMessage: "failed" })]);
    assert.deepEqual(flattenedAssistantBlocks(result, 1), content);
    assert.equal(refOwners(result).filter(([ordinal]) => ordinal === 1).length, 1);
    const fragments = result.items.flatMap((item) => item.kind === "process" ? item.children : [item])
      .filter((item) => item.kind === "message" && item.sourceIndex === 1);
    assert.equal(fragments.filter((item) => !item.omitUsage).length, 1);
    assert.equal(fragments.filter((item) => !item.omitStatus).length, 1);
    assert.equal(fragments.filter((item) => item.showTimestamp).length, 1);
    for (const item of result.items.filter((item) => item.kind === "process")) {
      assert.equal(item.children.some((child) => child.kind === "message" && child.assistantBlocks?.some((block) => block.type === "text" || block.type === "image")), false);
    }
  }
});

test("wide sources and long turns use a bounded number of source/block reads", () => {
  let blockReads = 0;
  let timestampReads = 0;
  const sources = Array.from({ length: 300 }, (_, index) => {
    const blocks = Array.from({ length: 120 }, (_, block) => block % 3 === 0 ? text("body") : block % 3 === 1 ? tool() : thinking("reason"));
    if (index === 299) blocks[119] = text("final answer");
    const content = new Proxy(blocks, { get(target, property, receiver) {
      if (/^\d+$/.test(String(property))) blockReads++;
      return Reflect.get(target, property, receiver);
    } });
    const source = assistant(content);
    Object.defineProperty(source, "timestamp", { get() { timestampReads++; return 1_000 + index; } });
    return source;
  });
  const result = plan([user(), ...sources]);
  assert.ok(result.items.length > 300);
  assert.ok(blockReads < 36_000 * 12, `block reads must be linear, got ${blockReads}`);
  assert.ok(timestampReads < sources.length * 6, `timestamp reads must be linear, got ${timestampReads}`);
  assert.equal(result.items.filter((item) => item.turnContent).length, 1);
});

test("custom rows retain their position and tool results do not become process children", () => {
  const custom = { role: "custom", customType: "extension", content: "card" };
  const messages = [user(), assistant([tool("first")]), { role: "toolResult", toolCallId: "first", content: [text("result")] }, custom, assistant([tool("last"), text("done")])];
  const result = plan(messages);
  assert.deepEqual(result.items.map((item) => item.kind), ["message", "process", "message"]);
  assert.equal(result.items[1].messageCount, 3);
  assert.deepEqual(result.items[1].children.filter((item) => item.kind === "message").map((item) => item.sourceIndex), [1, 3, 4]);
  assert.deepEqual(result.items.at(-1).turnContent, [...messages[1].content, ...messages[4].content]);
});

test("error-only selected finals retain one complete-turn context on their metadata owner", () => {
  for (const content of [[], [thinking("reason")], [tool("only")], [text("progress"), tool("last")]]) {
    const result = plan([user(), assistant(content, { stopReason: "error", errorMessage: "failed" })]);
    const output = result.items.flatMap((item) => item.kind === "process" ? item.children : [item])
      .filter((item) => item.kind === "message" && item.turnContent !== undefined);
    assert.equal(output.length, 1);
    assert.deepEqual(output[0].turnContent, content);
    assert.equal(output[0].omitStatus, false);
  }
});
