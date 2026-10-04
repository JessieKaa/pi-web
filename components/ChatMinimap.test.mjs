import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".module.css")) return nextLoad(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: "export default new Proxy({}, { get: (_, key) => String(key) });",
    };
  },
});

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { AssistantOutline, getAssistantAnswerMarkdown } = await jiti.import("./ChatMinimap.tsx");

test("renders math in headings without disabling heading navigation", () => {
  const html = renderToStaticMarkup(
    React.createElement(AssistantOutline, {
      markdown: String.raw`# Inline $f_{k,t+1}$

## Parentheses \(x^2 + y^2\)`,
      onHeadingClick() {},
    }),
  );

  assert.match(html, /class="katex"/);
  assert.match(html, /data-preview-heading-index="0"/);
  assert.match(html, /data-preview-heading-index="1"/);
  assert.doesNotMatch(html, /disabled=""/);
});

const {
  getConnectedMessageElement, getNavigationTarget, sameNavigationRefs,
} = await jiti.import("./chat-navigation.ts");

test("answer previews retain splitFinal trailing-answer semantics", () => {
  const message = { role: "assistant", content: [
    { type: "text", text: "# Intermediate body" },
    { type: "toolCall", id: "tool", name: "read", arguments: {} },
    { type: "text", text: "# Actual answer" },
    { type: "thinking", thinking: "hidden" },
  ] };
  assert.equal(getAssistantAnswerMarkdown(message), "# Actual answer");
});

test("navigation re-resolves replaced/detached elements from current refs", () => {
  const user = { role: "user" };
  const assistant = { role: "assistant" };
  const cached = { isConnected: false };
  const replacement = { isConnected: true };
  const refs = [null, cached];
  assert.equal(getConnectedMessageElement([user, assistant], refs, assistant), null);
  refs[1] = replacement;
  assert.deepEqual(getConnectedMessageElement([user, assistant], refs, assistant), { ordinal: 1, element: replacement });
  assert.equal(sameNavigationRefs([null, cached], refs), false, "equal heights do not hide a replacement");
  assert.equal(sameNavigationRefs(refs.slice(), refs), true);
});

test("shared source owners resolve after prepend, skipping non-ref roles", () => {
  const user = { role: "user" };
  const first = { role: "assistant" };
  const second = { role: "assistant" };
  const older = { role: "user" };
  const wrapper = { isConnected: true };
  const messages = [older, { role: "toolResult" }, user, first, { role: "custom" }, second];
  const refs = [null, null, wrapper, wrapper];
  assert.deepEqual(getConnectedMessageElement(messages, refs, first), { ordinal: 2, element: wrapper });
  assert.deepEqual(getConnectedMessageElement(messages, refs, second), { ordinal: 3, element: wrapper });
  assert.equal(getConnectedMessageElement(messages.slice(0, 2), refs, first), null, "removed sources cannot jump to another ordinal");
});

test("heading lookup is scoped to the ref fragment, not another source in a shared wrapper", () => {
  const firstHeading = { isConnected: true, name: "first" };
  const secondHeading = { isConnected: true, name: "second" };
  const firstAnswer = { querySelectorAll: () => ({ item: () => firstHeading }) };
  const secondAnswer = { querySelectorAll: () => ({ item: () => secondHeading }) };
  const wrapper = {
    isConnected: true, matches: () => false,
    querySelector: (selector) => ({
      '[data-message-answer-ordinal="1"]': firstAnswer,
      '[data-message-answer-ordinal="2"]': secondAnswer,
    })[selector] ?? null,
  };
  assert.equal(getNavigationTarget(wrapper, 1, 0), firstHeading);
  assert.equal(getNavigationTarget(wrapper, 2, 0), secondHeading);
  assert.equal(getNavigationTarget(wrapper, 3, 0), wrapper, "collapsed/missing source falls back to the mounted message owner");
  secondHeading.isConnected = false;
  assert.equal(getNavigationTarget(wrapper, 2, 0), wrapper, "detached heading falls back too");
  assert.equal(getNavigationTarget(wrapper, 1), wrapper);
});

test("heading-miss fallback stays on a top-level answer fragment", () => {
  const wrapper = {
    isConnected: true, matches: () => true,
    querySelectorAll: () => ({ item: () => null }),
  };
  assert.equal(getNavigationTarget(wrapper, 4, 99), wrapper);
});

test("entry identity survives refreshed message objects and prepend without using a stale ordinal", () => {
  const oldSource = { role: "assistant" };
  const refreshedSource = { role: "assistant" };
  const older = { role: "user" };
  const wrapper = { isConnected: true };
  const messages = [older, { role: "toolResult" }, refreshedSource];
  const refs = [null, wrapper];
  assert.deepEqual(getConnectedMessageElement(messages, refs, oldSource, "answer-id", ["older-id", "tool-id", "answer-id"]),
    { ordinal: 1, element: wrapper });
  assert.equal(getConnectedMessageElement(messages, refs, oldSource, "removed-id", ["older-id", "tool-id", "answer-id"]), null);
});
