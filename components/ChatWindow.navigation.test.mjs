import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { HistoryTranscript } = await jiti.import("./ChatWindow.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");
const { getVisibleRenderWindow } = await jiti.import("../lib/chat-lazy-load.ts");
const {
  createMessageRefRegistry, getRefIndices, revealPlanItemCount,
} = await jiti.import("./chat-navigation.ts");

function registryFixture() {
  const refs = { current: [] };
  const lastUser = { current: null };
  return { refs, lastUser, registry: createMessageRefRegistry(refs, lastUser) };
}

function renderHistory(messages, items, options = {}) {
  return renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(HistoryTranscript, {
      messages, entryIds: messages.map((_, index) => `entry-${index}`),
      plan: { items, lastUserMessageIndex: -1 }, visibleCount: items.length,
      historyHasMore: false, loadingOlderHistory: false,
      messageRefs: { current: [] }, lastUserMsgRef: { current: null },
      sentinelRef() {}, onSentinelEvent() {}, toolResultsMap: new Map(), modelNames: {},
      isSubagentMode: false, sessionBusy: false, isNew: false,
      handleFork() {}, handleNavigate() {}, handleEditContent() {},
      forkingEntryId: null, tokenSpeedEnabled: false, t: (key) => key, ...options,
    })));
}

const assistant = (content) => ({ role: "assistant", content, timestamp: 2000, stopReason: "stop" });
const thinking = (sourceIndex, blockIndex = 0) => ({
  kind: "thinking", key: `thinking-${sourceIndex}-${blockIndex}`, refIndices: [sourceIndex],
  segments: [{ block: { type: "thinking", thinking: "private reasoning" }, blockIndex,
    messageIndex: sourceIndex, entryId: `entry-${sourceIndex}`, duration: 2 }],
});

test("reveals all 43 plan items for four sources, not twice the source count", () => {
  const sources = ["user", "assistant", "user", "assistant"];
  const items = Array.from({ length: 43 }, (_, index) => ({ kind: "thinking", key: `fragment-${index}` }));
  const visibleCount = revealPlanItemCount(sources.length * 2, items.length);
  assert.equal(visibleCount, 43);
  assert.deepEqual(getVisibleRenderWindow(items.length, visibleCount), { startIndex: 0, hasMore: false });
  assert.equal(revealPlanItemCount(80, items.length), 80, "never shrink an existing window");
});

test("shared wrapper owns every unique source ordinal and releases on unmount", () => {
  const { refs, registry } = registryFixture();
  const node = { isConnected: true };
  const indices = getRefIndices({ refIndex: 1, refIndices: [1, 2, 3, 2] });
  assert.deepEqual(indices, [1, 2, 3]);
  const cleanup = registry.register(node, indices);
  assert.deepEqual(refs.current.slice(1), [node, node, node]);
  cleanup();
  assert.deepEqual(refs.current.slice(1), [null, null, null]);
  assert.deepEqual(getRefIndices({ refIndex: 1, refIndices: [2], attachRef: false }), []);
});

test("equal-height replacement and late cleanup preserve the current owner and last-user anchor", () => {
  const { refs, lastUser, registry } = registryFixture();
  const oldNode = { isConnected: false, height: 24 };
  const newNode = { isConnected: true, height: 24 };
  const oldCleanup = registry.register(oldNode, [0], true);
  const cleanup = registry.register(newNode, [0], true);
  oldCleanup();
  assert.equal(refs.current[0], newNode);
  assert.equal(lastUser.current, newNode);
  cleanup();
  assert.equal(refs.current[0], null);
  assert.equal(lastUser.current, null);
});

test("older-history prepend moves a shared wrapper's ordinals without obsolete owners", () => {
  const { refs, lastUser, registry } = registryFixture();
  const node = { isConnected: true };
  const before = registry.register(node, [0, 1], true);
  const after = registry.register(node, [2, 3], true);
  before();
  assert.deepEqual(refs.current, [null, null, node, node]);
  assert.equal(lastUser.current, node);
  after();
  assert.deepEqual(refs.current, [null, null, null, null]);
});

test("final to visible parent/key migration cannot be cleared by the old attachment, even on the same node", () => {
  const { refs, registry } = registryFixture();
  const node = { isConnected: true };
  const finalCleanup = registry.register(node, [1]);
  const visibleCleanup = registry.register(node, [1]);
  finalCleanup();
  finalCleanup();
  assert.equal(refs.current[1], node);
  visibleCleanup();
  assert.equal(refs.current[1], null);
});

test("the actual transcript keeps shared process children unmounted and preserves partial labels", () => {
  const messages = [assistant([{ type: "text", text: "hidden child answer" }])];
  const html = renderHistory(messages, [{
    kind: "process", key: "shared", refIndex: 0, refIndices: [0, 1],
    messageCount: 2, toolCallCount: 1, hasError: false, partial: true,
    children: [{ kind: "message", sourceIndex: 0, entryKey: "entry-0", refIndices: [0] }, thinking(0)],
  }]);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /chat\.processPartial/);
  assert.doesNotMatch(html, /hidden child answer|private reasoning/);
  assert.doesNotMatch(html, /data-message-answer-ordinal/);
});

test("isolated thinking stays visible as its own collapsed disclosure", () => {
  const html = renderHistory([assistant([])], [thinking(0)]);
  assert.match(html, /Thinking/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /private reasoning|chat-process-summary/);
});

test("top-level message fragments without refs still render an answer-scoped stable wrapper", () => {
  const messages = [assistant([{ type: "text", text: "visible answer" }])];
  const html = renderHistory(messages, [{
    kind: "message", sourceIndex: 0, entryKey: "entry-0", attachRef: false,
    assistantBlocks: messages[0].content, assistantBlockIndices: [0], showTimestamp: false,
  }]);
  assert.match(html, /visible answer/);
  assert.match(html, /data-message-answer-ordinal="0"/);
  assert.equal(messages[0].timestamp, 2000, "display suppression must not remove source timing");
});

test("only splitFinal-aligned fragments get heading scope, including cloned blocks with explicit indices", () => {
  const messages = [assistant([
    { type: "text", text: "intermediate body" },
    { type: "toolCall", toolCallId: "tool", toolName: "read", input: {} },
    { type: "text", text: "final answer" },
  ])];
  const fragment = (blockIndex) => ({ kind: "message", sourceIndex: 0, entryKey: "entry-0",
    assistantBlocks: [{ ...messages[0].content[blockIndex] }], assistantBlockIndices: [blockIndex], showTimestamp: false });
  const intermediate = renderHistory(messages, [fragment(0)]);
  const answer = renderHistory(messages, [fragment(2)]);
  assert.match(intermediate, /intermediate body/);
  assert.doesNotMatch(intermediate, /data-message-answer-ordinal/);
  assert.match(answer, /data-message-answer-ordinal="0"/);
});

test("collapsed process summaries defer child overrides and fragment JSX preparation", () => {
  const content = [{ type: "toolCall", toolCallId: "lazy", toolName: "read", input: {} }];
  Object.defineProperty(content, "indexOf", { value() { throw new Error("folded child must not be prepared"); } });
  const html = renderHistory([assistant(content)], [{
    kind: "process", key: "lazy-process", refIndices: [0], messageCount: 1,
    toolCallCount: 1, hasError: false,
    children: [{ kind: "message", sourceIndex: 0, entryKey: "entry-0", assistantBlocks: [content[0]], omitUsage: true }],
  }]);
  assert.match(html, /chat-process-summary/);
  assert.doesNotMatch(html, /data-message-role="assistant"/);
});
