import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { MessageView, ThinkingBlock, getToolCallInputText, getToolCallDuration, finalizeStreamingDurations, haveSameWrittenFiles, replaceUserMessageText } = await jiti.import("./MessageView.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");

const source = await import("node:fs").then((fs) => fs.readFileSync(new URL("./MessageView.tsx", import.meta.url), "utf8"));

function renderMessage(message, props = {}) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MessageView, { message, ...props }),
    ),
  );
}

const COMPLETE_SKILL_EXPANSION = `<skill name="review" location="/skills/review/SKILL.md">
References are relative to /skills/review.

Review the supplied files.
</skill>

src/main.ts`;

test("compares derived written files by path so MessageView updates when tool results resolve", () => {
  assert.equal(haveSameWrittenFiles(undefined, undefined), true);
  assert.equal(haveSameWrittenFiles([{ filePath: "/tmp/old.ts" }], [{ filePath: "/tmp/old.ts" }]), true);
  assert.equal(haveSameWrittenFiles([], [{ filePath: "/tmp/new.ts" }]), false);
  assert.equal(haveSameWrittenFiles([{ filePath: "/tmp/old.ts" }], [{ filePath: "/tmp/new.ts" }]), false);
  assert.match(source, /haveSameWrittenFiles\(prev\.writtenFiles, next\.writtenFiles\)/);
});

test("renders user prompts as right-aligned compact bubbles without role labels", () => {
  const html = renderMessage({ role: "user", content: "build a game to play", timestamp: Date.now() });
  assert.match(html, /class="chat-user-row"/);
  assert.match(html, /class="chat-user-bubble"/);
  assert.match(html, /class="chat-user-actions-btns"/);
  assert.doesNotMatch(html, />USER</);
});

test("collapses compaction summary content by default", () => {
  const html = renderMessage({
    role: "custom",
    customType: "compaction",
    content: "## Goal\n\nkeep-this-summary-hidden",
  });

  assert.match(html, /class="compaction-content-toggle"/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /Show details/);
  assert.doesNotMatch(html, /keep-this-summary-hidden/);
  assert.match(source, /detailsExpanded && \(/);
});

test("fork action uses fork copy, not new-session wording", () => {
  assert.match(source, /i18n\.forkSession/);
  assert.match(source, /i18n\.forkSessionTitle/);
  assert.doesNotMatch(source, /t\("i18n\.newSession"\)/);
});

test("does not print an ASSISTANT role label", () => {
  const html = renderMessage({ role: "assistant", content: [{ type: "text", text: "Done" }] });
  assert.doesNotMatch(html, />ASSISTANT</);
});

test("token speed is dim monospace text, not a traffic-light pill", () => {
  assert.doesNotMatch(source, /#53b3cb|#9bc53d|#f9c22e|#e01a4f/);
  assert.match(source, /i18n\.estimatedTokenSpeed/);
  assert.match(source, /fontVariantNumeric: "tabular-nums"/);
  assert.match(source, /whiteSpace: "nowrap"/);
  assert.match(source, /flexWrap: "wrap"/);
});

test("token speed clock starts when the first tokens appear, not on the next poll", () => {
  assert.match(source, /estimatedTokens > 0 && streamStartRef\.current === null/);
  assert.match(source, /computeStreamingTps/);
  assert.doesNotMatch(source, /if \(tokens === 0\) return/);
});

test("renders a provider error when the assistant message has no content", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [],
    stopReason: "error",
    errorMessage: "OpenAI API error (403): <html>request forbidden</html>",
  });

  assert.match(html, /role="alert"/);
  assert.match(html, /Error: OpenAI API error \(403\)/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
});

test("renders partial assistant content before the provider error", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: "Partial response" }],
    stopReason: "error",
    errorMessage: "Connection closed",
  });

  assert.match(html, /Partial response/);
  assert.match(html, /Error: Connection closed/);
});

test("renders a stopped status for an empty aborted turn", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [],
    stopReason: "aborted",
  });

  assert.match(html, /role="status"/);
  assert.match(html, /Stopped/);
  assert.doesNotMatch(html, /Error:/);
});

test("keeps partial aborted content and a stopped status", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: "Halfway there" }],
    stopReason: "aborted",
  });

  assert.match(html, /Halfway there/);
  assert.match(html, /Stopped/);
});

test("keeps streamed tool input out of collapsed markup while counting it", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-write-1",
    toolName: "write",
    input: {},
    rawInput: '{"path":"/tmp/file","content":"secret-stream-fragment',
  };
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { isStreaming: true });

  assert.match(html, /write/);
  assert.match(html, /Generating parameters/);
  assert.doesNotMatch(html, /secret-stream-fragment/);
  assert.equal(getToolCallInputText(block), block.rawInput);
});

test("renders thinking content through the shared Markdown renderer", async () => {
  const source = await import("node:fs/promises").then(({ readFile }) => readFile(new URL("./MessageView.tsx", import.meta.url), "utf8"));

  assert.match(source, /<SafeMarkdownBody className="markdown-thinking"/);
  assert.match(source, /isStreaming=\{isStreaming\} cwd=\{cwd\} onOpenFile=\{onOpenFile\}/);
  assert.doesNotMatch(source, /whiteSpace: "pre-wrap",\s*background: "var\(--bg-panel\)"/);
});

test("renders forced-open grouped thinking without a nested disclosure", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(ThinkingBlock, {
        block: { type: "thinking", thinking: "Grouped reasoning" },
        blockIndex: 0,
        embedded: true,
        forceExpanded: true,
      }),
    ),
  );

  assert.match(html, /Grouped reasoning/);
  assert.doesNotMatch(html, /<button/);
});

function assistantWithThinkingAndTool() {
  return {
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [
      { type: "thinking", thinking: "## Plan\n\n- inspect\n- fix" },
      {
        type: "toolCall",
        toolCallId: "tool-1",
        toolName: "bash",
        input: { command: 'printf "hello"\nnext line' },
      },
    ],
    stopReason: "toolUse",
  };
}

test("collapses historical thinking and tool inputs by default", () => {
  const html = renderMessage(assistantWithThinkingAndTool());

  assert.doesNotMatch(html, /<h2>Plan<\/h2>/);
  assert.doesNotMatch(html, /<li>inspect<\/li>/);
  assert.doesNotMatch(html, /command: printf/);
});

test("expands thinking and tool inputs for a live message", () => {
  const html = renderMessage(assistantWithThinkingAndTool(), { defaultDetailsExpanded: true });

  assert.match(html, /<h2>Plan<\/h2>/);
  assert.match(html, /<li>inspect<\/li>/);
  // Expanded input now renders pretty JSON (rawInput approach).
  assert.match(html, /&quot;command&quot;: &quot;printf \\&quot;hello\\&quot;\\nnext line&quot;/);
});

test("keeps streaming thinking and tool inputs collapsed by default", () => {
  const html = renderMessage(assistantWithThinkingAndTool(), { isStreaming: true });

  assert.doesNotMatch(html, /<h2>Plan<\/h2>/);
  assert.doesNotMatch(html, /<li>inspect<\/li>/);
  assert.doesNotMatch(html, /command: printf/);
});

test("renders a complete SDK skill expansion as a compact command", () => {
  const html = renderMessage({
    role: "user",
    content: COMPLETE_SKILL_EXPANSION,
  });

  assert.match(html, /\/skill:review/);
  assert.match(html, /src\/main\.ts/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /Review the supplied files/);
});

test("does not collapse incomplete skill-looking user text", () => {
  const html = renderMessage({
    role: "user",
    content: '<skill name="review" location="/skills/review/SKILL.md">\nordinary user text',
  });

  assert.match(html, /ordinary user text/);
  assert.doesNotMatch(html, /aria-expanded/);
});

test("keeps attached images when restoring a compact command for editing", () => {
  const image = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "QUJDRA==" },
  };
  const restored = replaceUserMessageText({
    role: "user",
    content: [{ type: "text", text: COMPLETE_SKILL_EXPANSION }, image],
  }, "/skill:review src/main.ts");

  assert.deepEqual(restored.content, [
    { type: "text", text: "/skill:review src/main.ts" },
    image,
  ]);
});

test("renders user-message images as buttons that open a larger preview", () => {
  const html = renderMessage({
    role: "user",
    content: [
      { type: "text", text: "inspect this" },
      { type: "image", data: "YWJj", mimeType: "image/png" },
    ],
    timestamp: Date.now(),
  });

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(html, /<img[^>]+src="data:image\/png;base64,YWJj"/);
});

test("keeps a streaming write collapsed until the user expands it", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "qwen",
    content: [{
      type: "toolCall",
      toolCallId: "call-1",
      toolName: "write",
      input: { path: "/tmp/a.md", content: "# Hello" },
    }],
  }, { isStreaming: true });

  assert.match(html, />write</);
  assert.match(html, /\/tmp\/a\.md/);
  assert.doesNotMatch(html, /# Hello/);
});

test("renders custom-message images as buttons that open a larger preview", () => {
  const html = renderMessage({
    role: "custom",
    customType: "extension",
    content: [{ type: "image", data: "YWJj", mimeType: "image/png" }],
    timestamp: Date.now(),
  });

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(html, /<img[^>]+src="data:image\/png;base64,YWJj"/);
});

test("collapses displayable subagent notifications by default", () => {
  const html = renderMessage({
    role: "custom",
    customType: "pi-web:subagent-notification",
    display: true,
    content: `Subagent report: ${"summary ".repeat(30)}PRIVATE_REPORT_TAIL`,
    details: { kind: "pi-web-subagent", status: "completed" },
  });

  assert.match(html, /pi-web:subagent-notification/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /Subagent report:/);
  assert.doesNotMatch(html, /PRIVATE_REPORT_TAIL/);
  assert.match(source, /const contentAndDetailsDisclosure = contentCollapsedByDefault/);
  assert.match(source, /if \(contentAndDetailsDisclosure\) setContentExpanded\(\(v\) => !v\)/);
});

test("completed usage line includes billed t/s when timestamps exist", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "opencode-go",
    model: "deepseek-v4-flash",
    content: [{ type: "text", text: "Done" }],
    usage: { input: 2577, output: 821, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0002 } },
    timestamp: 2000,
  }, { prevTimestamp: 1000 });

  assert.match(html, /821 out/);
  assert.match(html, /821\.0 t\/s/);
  assert.match(html, /\$0\.0002/);
});

test("completed t/s uses billed output when reasoning is already folded in", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "GROKCPA",
    model: "grok-4.5",
    content: [{ type: "text", text: "Done" }],
    usage: { input: 100, output: 1617, reasoning: 1493, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    timestamp: 2000,
  }, { prevTimestamp: 1000 });

  assert.match(html, /1617\.0 t\/s/);
  assert.doesNotMatch(html, /3110/);
});

test("hides t/s on the usage line when token speed is disabled", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "opencode-go",
    model: "deepseek-v4-flash",
    content: [{ type: "text", text: "Done" }],
    usage: { input: 2577, output: 821, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0002 } },
    timestamp: 2000,
  }, { prevTimestamp: 1000, tokenSpeedEnabled: false });

  assert.match(html, /821 out/);
  assert.doesNotMatch(html, /t\/s/);
});

test("omits completed t/s when generation timestamps are missing", () => {
  const html = renderMessage({
    role: "assistant",
    content: [{ type: "text", text: "Done" }],
    usage: { input: 10, output: 821, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
  });

  assert.doesNotMatch(html, /t\/s/);
});

test("keeps the assistant usage line on a single row with ellipsis", () => {
  const html = renderMessage({
    role: "assistant",
    content: [{ type: "text", text: "Done" }],
    usage: { input: 3196, output: 314, cacheRead: 220288, cacheWrite: 0, cost: { total: 0 } },
    timestamp: Date.now(),
  });

  assert.match(html, /font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0/);
});

test("collapsed deferred tool result omits its body and keeps the header", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-deferred-1",
    toolName: "read",
    input: { path: "/tmp/x" },
  };
  const deferredResult = {
    role: "toolResult",
    toolCallId: "call-deferred-1",
    content: [],
    deferred: true,
    contentLength: 50_000,
    entryId: "tr-deferred-1",
  };
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { toolResults: new Map([["call-deferred-1", deferredResult]]) });

  assert.match(html, /data-tool-call-id="call-deferred-1"/);
  assert.match(html, /read/);
  // Collapsed by default: no loading text, no result body.
  assert.doesNotMatch(html, /Loading tool result/);
});

const urlImage = { type: "image", source: { type: "url", url: "https://example.test/answer.png" } };
const base64Image = { type: "image", source: { type: "base64", media_type: "image/png", data: "YWJj" } };

function toolCall(id) {
  return { type: "toolCall", toolCallId: id, toolName: "read", input: { path: "/tmp/test" } };
}

function toolResult(id, timestamp) {
  return { role: "toolResult", toolCallId: id, timestamp, content: [{ type: "text", text: "ok" }] };
}

function trackedResults(entries) {
  const reads = [];
  const results = new Map(entries);
  results.get = (id) => {
    reads.push(id);
    return Map.prototype.get.call(results, id);
  };
  const forbidTraversal = () => { throw new Error("must not traverse all tool results"); };
  results[Symbol.iterator] = forbidTraversal;
  results.entries = forbidTraversal;
  results.keys = forbidTraversal;
  results.values = forbidTraversal;
  results.forEach = forbidTraversal;
  return { results, reads };
}

test("renders assistant URL/base64 images in their original text/image block order", () => {
  const html = renderMessage({
    role: "assistant",
    content: [
      { type: "text", text: "before-image" },
      urlImage,
      { type: "text", text: "between-images" },
      base64Image,
      { type: "text", text: "after-image" },
    ],
  });
  // React may prepend URL image preload links: assert the actual body nodes' order.
  const positions = [
    html.indexOf("<p>before-image</p>"),
    html.indexOf('<img src="https://example.test/answer.png"'),
    html.indexOf("<p>between-images</p>"),
    html.indexOf('<img src="data:image/png;base64,YWJj"'),
    html.indexOf("<p>after-image</p>"),
  ];
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.equal((html.match(/aria-label="Preview image"/g) ?? []).length, 2);
  assert.match(html, /alt="Attached image 2"/);
  assert.match(html, /alt="Attached image 4"/);
});

test("image-only assistant messages stay visible with bounded, accessible preview buttons", () => {
  for (const isStreaming of [false, true]) {
    for (const image of [urlImage, base64Image, { type: "image", data: "YWJj", mimeType: "image/png" }]) {
      const html = renderMessage({ role: "assistant", content: [image] }, { isStreaming });
      assert.match(html, /data-message-role="assistant"/);
      assert.match(html, /<button[^>]*type="button"[^>]*aria-label="Preview image"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"/);
      assert.match(html, /<img[^>]+alt="Attached image 1"/);
      assert.match(html, /align-self:flex-start;max-width:100%/);
      assert.match(html, /max-width:min\(100%, 480px\);max-height:320px/);
      assert.match(html, /object-fit:contain;display:block/);
      assert.doesNotMatch(html, /title="Copy message"/);
    }
  }
  // Give the opened preview the same accessible description as the inline image.
  assert.match(source, /<ImagePreview src=\{src\} alt=\{alt\}/);
});

test("an assistant image with an empty URL does not create an empty-src preview", () => {
  const html = renderMessage({ role: "assistant", content: [{ type: "image", source: { type: "url", url: "" } }] });
  assert.doesNotMatch(html, /<img|aria-label="Preview image"/);
});

test("keeps user images before their text with the existing compact dimensions", () => {
  const html = renderMessage({ role: "user", content: [{ type: "text", text: "user-image-text" }, urlImage] });
  assert.ok(html.indexOf('<img src="https://example.test/answer.png"') < html.indexOf("<p>user-image-text</p>"));
  assert.match(html, /max-width:240px;max-height:240px/);
});

test("assistant fragments without tool calls never access the tool-results map", () => {
  const unreadableResults = new Proxy(new Map(), {
    get() { throw new Error("non-tool fragment must not read tool results"); },
  });
  for (const content of [
    [{ type: "text", text: "plain-text-fragment" }],
    [urlImage],
    [{ type: "text", text: "mixed-fragment" }, base64Image],
    [{ type: "thinking", thinking: "historical reasoning" }],
  ]) {
    const message = { role: "assistant", timestamp: 1000, content };
    assert.doesNotThrow(() => renderMessage(message, { toolResults: unreadableResults }));
    assert.equal(MessageView.compare(
      { message, toolResults: new Map() },
      { message, toolResults: unreadableResults },
    ), true);
  }
});

test("tool fragments perform one lookup per current call and never traverse unrelated results", () => {
  const entries = Array.from({ length: 2000 }, (_, index) => [`unrelated-${index}`, toolResult(`unrelated-${index}`, 99_000)]);
  entries.push(["current-a", toolResult("current-a", 2600)], ["current-b", toolResult("current-b", 4100)]);
  const { results, reads } = trackedResults(entries);
  const html = renderMessage({
    role: "assistant",
    timestamp: 1000,
    content: [{ type: "text", text: "tool fragment" }, toolCall("current-a"), urlImage, toolCall("current-b")],
  }, { toolResults: results });
  assert.deepEqual(reads, ["current-a", "current-b"]);
  assert.match(html, />2s<\/span>/);
  assert.match(html, />3s<\/span>/);
  assert.doesNotMatch(html, />98s<\/span>/);
});

test("tool duration retains rounded positive seconds and missing-timestamp semantics", () => {
  const cases = [
    [undefined, 1000, undefined],
    [toolResult("x", undefined), 1000, undefined],
    [toolResult("x", 0), 1000, undefined],
    [toolResult("x", 3000), undefined, undefined],
    [toolResult("x", 3000), 0, undefined],
    [toolResult("x", 500), 1000, undefined],
    [toolResult("x", 1000), 1000, undefined],
    [toolResult("x", 1499), 1000, undefined],
    [toolResult("x", 1500), 1000, 1],
    [toolResult("x", 2499), 1000, 1],
    [toolResult("x", 2500), 1000, 2],
  ];
  for (const [result, timestamp, expected] of cases) {
    assert.equal(getToolCallDuration(result, timestamp), expected);
  }
});

test("tool headers omit missing and non-positive durations", () => {
  const ids = ["missing", "no-timestamp", "earlier", "same", "rounds-to-zero"];
  const { results, reads } = trackedResults([
    ["no-timestamp", toolResult("no-timestamp", undefined)],
    ["earlier", toolResult("earlier", 500)],
    ["same", toolResult("same", 1000)],
    ["rounds-to-zero", toolResult("rounds-to-zero", 1499)],
  ]);
  const html = renderMessage({ role: "assistant", timestamp: 1000, content: ids.map(toolCall) }, { toolResults: results });
  assert.deepEqual(reads, ids);
  assert.doesNotMatch(html, />-?\d+s<\/span>/);
});

test("MessageView memo compares only relevant tool results and keeps display props significant", () => {
  const message = { role: "assistant", timestamp: 1000, content: [toolCall("current")] };
  const result = toolResult("current", 3000);
  const previous = trackedResults([["current", result], ["unrelated", toolResult("unrelated", 10_000)]]);
  const next = trackedResults([["current", result], ["unrelated", toolResult("unrelated", 20_000)]]);
  const props = { message, toolResults: previous.results };
  assert.equal(MessageView.compare(props, { ...props, toolResults: next.results }), true);
  assert.deepEqual(previous.reads, ["current"]);
  assert.deepEqual(next.reads, ["current"]);
  assert.equal(MessageView.compare(props, { ...props, toolResults: new Map([["current", { ...result }]]) }), false);
  assert.equal(MessageView.compare(props, { ...props, toolResults: new Map() }), false);
  for (const change of [
    { message: { ...message } }, { isStreaming: true }, { sessionId: "session" }, { entryId: "entry" },
    { defaultDetailsExpanded: true }, { showTimestamp: true }, { prevTimestamp: 500 },
    { modelNames: {} }, { tokenSpeedEnabled: false }, { cwd: "/tmp" }, { onOpenFile() {} },
    { writtenFiles: [{ filePath: "/tmp/new.ts" }] },
  ]) {
    assert.equal(MessageView.compare(props, { ...props, ...change }), false);
  }
});

test("stream-end finalization preserves state identity when no timings are pending", () => {
  const previous = new Map([[0, 2]]);
  assert.equal(finalizeStreamingDurations(previous, new Map(), 9000), previous);
  assert.equal(finalizeStreamingDurations(previous, new Map([[0, 1000]]), 9000), previous);
  // The historical mount also skips scheduling the updater altogether.
  assert.match(source, /if \(blockStartTimesRef\.current\.size > 0\) \{[\s\S]*?setStreamingDurations\(\(prev\) => finalizeStreamingDurations/);
});

test("stream-end finalization rounds unfinished timings without mutating settled state", () => {
  const previous = new Map([[0, 2]]);
  const starts = new Map([[0, 1000], [2, 6500], [3, 7900]]);
  const next = finalizeStreamingDurations(previous, starts, 9000);
  assert.notEqual(next, previous);
  assert.deepEqual([...previous], [[0, 2]]);
  assert.deepEqual([...next], [[0, 2], [2, 3], [3, 1]]);
  assert.equal(finalizeStreamingDurations(next, starts, 12_000), next);
});

test("collapsed deferred thinking stays lazy and oversized assistant text keeps its guard", () => {
  const deferred = renderMessage({ role: "assistant", content: [{ type: "thinking", thinking: "PRIVATE_DEFERRED_REASONING", deferred: true }] }, { sessionId: "session", entryId: "entry" });
  assert.match(deferred, /aria-expanded="false"/);
  assert.doesNotMatch(deferred, /PRIVATE_DEFERRED_REASONING|Loading thinking/);
  assert.match(source, /if \(!expanded \|\| !block\.deferred \|\| content !== null\) return/);
  assert.match(source, /if \(!expanded \|\| !result\?\.deferred \|\| loadedResult\) return/);

  const html = renderMessage({ role: "assistant", content: [{ type: "text", text: `PRIVATE_LARGE_TEXT${"x".repeat(100_000)}` }, urlImage] });
  assert.match(html, /Message content is very large/);
  assert.doesNotMatch(html, /PRIVATE_LARGE_TEXT/);
  assert.match(html, /<img src="https:\/\/example.test\/answer.png"/);
});

test("leaves paired tool-result image presentation unchanged", () => {
  const message = { role: "assistant", timestamp: 1000, content: [toolCall("paired")] };
  const textOnlyResult = toolResult("paired", 3000);
  const withImageResult = { ...textOnlyResult, content: [urlImage, ...textOnlyResult.content, base64Image] };
  for (const defaultDetailsExpanded of [false, true]) {
    const props = { defaultDetailsExpanded };
    const textOnlyHtml = renderMessage(message, { ...props, toolResults: new Map([["paired", textOnlyResult]]) });
    const withImageHtml = renderMessage(message, { ...props, toolResults: new Map([["paired", withImageResult]]) });
    assert.equal(withImageHtml, textOnlyHtml);
  }
  assert.equal(renderMessage(withImageResult), "");
});

test("keeps model labels and copy actions local to each text fragment", () => {
  for (const text of ["first-fragment", "second-fragment"]) {
    const html = renderMessage({ role: "assistant", provider: "provider", model: "model", content: [{ type: "text", text }, urlImage] }, {
      modelNames: { "provider:model": "Friendly model" },
    });
    assert.match(html, /Friendly model/);
    assert.equal((html.match(/title="Copy message"/g) ?? []).length, 1);
    assert.match(html, new RegExp(`<p>${text}</p>`));
    assert.doesNotMatch(html, new RegExp(text === "first-fragment" ? "second-fragment" : "first-fragment"));
  }
});

test("renders usage-only metadata for a thinking-only source fallback", () => {
  const html = renderMessage({
    role: "assistant", provider: "test", model: "test-model", content: [],
    usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  assert.match(html, /data-message-role="assistant"/);
  assert.match(html, /test-model/);
  assert.doesNotMatch(html, /role="alert"|role="status"/);
});
