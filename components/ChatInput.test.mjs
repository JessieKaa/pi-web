import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { ChatInput, ModelProviderGroup, ModelErrorBanner, ModelScopeWarningBanner, canRestoreUserMessage, composerThinkingBadgeLevel, filterModelOptions, getUserMessageText, getUserMessageDraftImages } = await jiti.import("./ChatInput.tsx");
const { cycleListIndex, getUpwardMenuMaxHeight } = await jiti.import("../lib/chat-composer-menu.ts");
const { replaceLinksWithMarkdown } = await jiti.import("../lib/html-links.ts");
const { clearDraft, getDraft, mergeRestoredSubmissionDraft, mergeRestoredSubmissionText, rekeyDraft, setDraft } = await jiti.import("../lib/draft-store.ts");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");

test("model provider group exposes collapsed selection and search expansion accessibly", () => {
  const render = (props) => renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(ModelProviderGroup, { provider: "example", count: 2, collapsed: true, searching: false, hasActiveModel: true, onToggle() {}, separated: false, ...props }, "model rows")));
  const collapsed = render({});
  assert.match(collapsed, /aria-expanded="false"/);
  assert.match(collapsed, /aria-label="example, 2 models, Contains current model"/);
  assert.match(collapsed, /\(2\)/);
  assert.match(collapsed, /hidden=""/);
  const searching = render({ searching: true });
  assert.match(searching, /aria-expanded="true"/);
  assert.match(searching, /disabled=""/);
  assert.doesNotMatch(searching, /hidden=""/);
  assert.match(render({ collapsed: false }), /aria-expanded="true"/);
});

test("renders the upstream model error", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelErrorBanner, {
        error: "Invalid models.json schema:\nproviders.custom.models.0.id must not be empty",
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Model error/);
  assert.match(html, /providers\.custom\.models\.0\.id must not be empty/);
});

test("does not render an empty model error", () => {
  assert.equal(
    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ModelErrorBanner, { error: null }))),
    "",
  );
});

test("renders enabledModels scope warnings", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelScopeWarningBanner, {
        warnings: ['No models match pattern "ghost-gateway/*"'],
      }),
    ),
  );

  assert.match(html, /Model scope warning/);
  assert.match(html, /ghost-gateway/);
  assert.equal(
    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ModelScopeWarningBanner, { warnings: [] }))),
    "",
  );
});

test("keeps the model selector visible when a model error leaves no options", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        modelError: "Invalid models.json schema",
        modelList: [],
        modelNames: {},
      }),
    ),
  );

  assert.match(html, />No models</);
  assert.match(html, /title="No available models"/);
});

test("shows the workspace hint inside the composer on the new-session home", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        cwd: "/Users/kale/pi-cwd-20260807",
        workspaceHint: "pi-cwd-20260807",
      }),
    ),
  );

  assert.match(html, /class="composer-workspace-hint"/);
  assert.match(html, /pi-cwd-20260807/);
  assert.match(html, /Working in pi-cwd-20260807/);
  assert.doesNotMatch(
    renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ChatInput, {
          onSend() {},
          onAbort() {},
          onModelChange() {},
          isStreaming: false,
        }),
      ),
    ),
    /composer-workspace-hint/,
  );
});

test("grows the composer with content up to its textarea cap", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");

  assert.match(source, /Let the textarea's capped content height grow the shell\./);
  assert.match(source, /flex: "0 1 auto",[\s\S]*?maxHeight: 200,[\s\S]*?overflow: "auto"/);
  assert.match(source, /Math\.min\(ta\.scrollHeight, 200\)/);
});

test("lays out attach, access, model, and reasoning like the reference composer", () => {
  assert.equal(composerThinkingBadgeLevel("auto"), null);
  assert.equal(composerThinkingBadgeLevel("high"), "high");

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        onThinkingLevelChange() {},
        onToolPresetChange() {},
        onCompact() {},
        isStreaming: false,
        model: { provider: "xai", modelId: "grok-4.6" },
        modelList: [{ provider: "xai", id: "grok-4.6", name: "grok-4.6" }],
        thinkingLevel: "high",
        toolPreset: "full",
      }),
    ),
  );

  assert.match(html, />All tools</);
  assert.match(html, /title="Change what the agent can do: All tools\. All built-in tools, including search"/);
  assert.match(html, />grok-4\.6</);
  assert.match(html, /data-thinking-badge="high"/);
  assert.doesNotMatch(html, />Compact context</);
  assert.doesNotMatch(html, /aria-label="More controls"/);
});

test("tool preset menu copy names the allowed actions", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /chat\.presetOffHint/);
  assert.match(source, /chat\.presetReadOnlyHint/);
  assert.match(source, /chat\.presetDefaultHint/);
  assert.match(source, /chat\.presetFullHint/);
});

test("shows and locks the optimistic model while a switch is pending", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        model: { provider: "deepseek", modelId: "deepseek-v4-flash" },
        modelList: [{ provider: "deepseek", id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" }],
        modelSwitching: true,
      }),
    ),
  );

  assert.match(html, /title="Switching model"/);
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /disabled=""/);
  assert.match(html, />DeepSeek V4 Flash</);
  assert.match(html, /animation:spin 0\.8s linear infinite/);
});

test("filters model options by name and id", () => {
  const options = [
    { provider: "ollama", modelId: "qwen3:latest", name: "Qwen 3" },
    { provider: "anthropic", modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { provider: "openai", modelId: "gpt-5.4", name: "GPT-5.4" },
  ];

  assert.deepEqual(filterModelOptions(options, "QWEN"), [options[0]]);
  assert.deepEqual(filterModelOptions(options, "claude-sonnet"), [options[1]]);
  assert.equal(filterModelOptions(options, "OpenAI").length, 0);
  assert.equal(filterModelOptions(options, "anthropic/claude").length, 0);
  assert.equal(filterModelOptions(options, "missing").length, 0);
  assert.equal(filterModelOptions(options, "  "), options);
});

test("caps an upward menu to the visible space above its anchor", () => {
  assert.equal(getUpwardMenuMaxHeight(343, 36), 299);
  assert.equal(getUpwardMenuMaxHeight(40, 36), 0);
});

test("restores text and base64 images when editing a user message", () => {
  const message = {
    role: "user",
    content: [
      { type: "text", text: "Review this image @src/example.ts " },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
    ],
  };

  assert.equal(getUserMessageText(message), "Review this image @src/example.ts ");
  assert.deepEqual(getUserMessageDraftImages(message), [
    { data: "AQID", mimeType: "image/png" },
  ]);
});

test("restores legacy flat image entries when editing a user message", () => {
  const message = {
    role: "user",
    content: [
      { type: "image", data: "AQID", mimeType: "image/jpeg" },
    ],
  };

  assert.deepEqual(getUserMessageDraftImages(message), [
    { data: "AQID", mimeType: "image/jpeg" },
  ]);
});

test("does not restore a historical message over a pending image attachment", () => {
  assert.equal(canRestoreUserMessage("", 0, 0), true);
  assert.equal(canRestoreUserMessage("", 1, 0), false);
  assert.equal(canRestoreUserMessage("", 0, 1), false);
  assert.equal(canRestoreUserMessage("draft", 0, 0), false);
});

test("restores a cleared submission using the queued React state", () => {
  let value = "failed submission";
  const updates = [
    () => "",
    (current) => mergeRestoredSubmissionText("failed submission", current),
  ];

  for (const update of updates) value = update(value);

  assert.equal(value, "failed submission");
  assert.equal(
    mergeRestoredSubmissionText("failed submission", "new draft"),
    "failed submission\n\nnew draft",
  );
  assert.equal(
    mergeRestoredSubmissionText("failed submission", "failed submission"),
    "failed submission\n\nfailed submission",
  );
});

test("keeps a failed first submission recoverable across a composer remount", () => {
  const image = { data: "AQID", mimeType: "image/png" };
  const restored = mergeRestoredSubmissionDraft(
    "failed submission",
    [image],
    "",
    [],
  );

  assert.deepEqual(restored, {
    value: "failed submission",
    images: [image],
  });
  assert.deepEqual(
    mergeRestoredSubmissionDraft("failed submission", [image], "new draft", []),
    {
      value: "failed submission\n\nnew draft",
      images: [image],
    },
  );
});

test("preserves duplicate image attachments when restoring a submission", () => {
  const image = { data: "AQID", mimeType: "image/png" };
  const restored = mergeRestoredSubmissionDraft("", [image, image], "", [image]);

  assert.deepEqual(restored.images, [image, image, image]);
});

test("moves a provisional new-session draft to the real session key", () => {
  const provisionalKey = "new:/tmp/rekey-test";
  const sessionKey = "session-rekey-test";
  clearDraft(provisionalKey);
  clearDraft(sessionKey);
  setDraft(provisionalKey, { value: "queued while preflight ran", images: [] });

  assert.deepEqual(rekeyDraft(provisionalKey, sessionKey), {
    value: "queued while preflight ran",
    images: [],
  });
  assert.equal(getDraft(provisionalKey), null);
  assert.deepEqual(getDraft(sessionKey), {
    value: "queued while preflight ran",
    images: [],
  });

  clearDraft(sessionKey);
});

test("rekey keeps a synchronously restored draft when React state is still empty", () => {
  const provisionalKey = "new:/tmp/rekey-race";
  const sessionKey = "session-rekey-race";
  clearDraft(provisionalKey);
  clearDraft(sessionKey);
  setDraft(provisionalKey, { value: "restored before state flush", images: [] });

  assert.deepEqual(
    rekeyDraft(provisionalKey, sessionKey, { value: "", images: [] }),
    { value: "restored before state flush", images: [] },
  );
  assert.equal(getDraft(provisionalKey), null);
  assert.deepEqual(getDraft(sessionKey), {
    value: "restored before state flush",
    images: [],
  });

  clearDraft(sessionKey);
});

test("renders compact errors above the input as a wrapping alert", () => {
  const error = "Compaction failed: OpenAI API error (403): <html>request forbidden</html>";
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        onClearCompactFeedback() {},
        isStreaming: false,
        compactError: error,
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /compaction-feedback is-error/);
  assert.match(html, /Compaction failed: OpenAI API error/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
  assert.match(html, /aria-label="Dismiss compaction error"/);
  assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
});

test("shows a live compaction status row above the composer", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        onAbortCompaction() {},
        isStreaming: false,
        isCompacting: true,
      }),
    ),
  );

  assert.match(html, /role="status"/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /Compacting context/);
  assert.match(html, />Stop</);
  assert.match(html, /compaction-feedback-spinner/);
  assert.ok(html.indexOf('role="status"') < html.indexOf("<textarea"));
});

test("replaces the running row with compact before and after token counts", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        isStreaming: false,
        compactResult: {
          reason: "manual",
          tokensBefore: 191000,
          estimatedTokensAfter: 42000,
        },
      }),
    ),
  );

  assert.match(html, /role="status"/);
  assert.match(html, /Context compacted/);
  assert.match(html, /191k -&gt; 42k · 149k freed/);
  assert.doesNotMatch(html, /Compacting context/);
});

test("keeps the running compaction row instead of a stale result", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        isStreaming: false,
        isCompacting: true,
        compactResult: {
          reason: "manual",
          tokensBefore: 191000,
          estimatedTokensAfter: 42000,
        },
        compactError: "Compaction failed",
      }),
    ),
  );

  assert.match(html, /Compacting context/);
  assert.doesNotMatch(html, /Context compacted/);
  assert.doesNotMatch(html, /role="alert"/);
});

test("keeps compaction actions coarse-pointer sized and still under reduced motion", async () => {
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /\.compaction-feedback\.is-error \{[^}]*white-space: pre-wrap/);
  assert.match(css, /\.compaction-feedback-spinner \{[^}]*animation:/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.compaction-feedback-spinner \{[^}]*animation: none/);
  assert.match(css, /@media \(pointer: coarse\) \{\s*\.compaction-feedback-action \{[^}]*min-height: 44px/);
});

test("keeps composer chip labels from wrapping", async () => {
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /\.composer-chip \{\s*display: flex;[^}]*white-space: nowrap/);
});

test("queue dock labels steering vs follow-up and only steers follow-ups", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const start = source.indexOf("function QueueDock(");
  const end = source.indexOf("function ModelNoticeBanner(", start);
  const dock = source.slice(start, end);
  assert.match(dock, /t\("chat\.queueKindSteer"\)/);
  assert.match(dock, /t\("chat\.queueKindFollowUp"\)/);
  assert.match(dock, /item\.kind === "followUp"/);
});

test("streaming composer shows a clickable interject button that steers", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  // Draft + running: filled ArrowUp 插话. Enter still queues on desktop;
  // mobile has no Enter-to-send, so ListPlus queues.
  assert.match(source, /\(value\.trim\(\) \|\| attachedImages\.length \|\| sessionReferences\.length\) && onSteer/);
  assert.match(source, /isMobile && \(value\.trim\(\) \|\| attachedImages\.length \|\| sessionReferences\.length\) && onFollowUp/);
  assert.match(source, /onClick=\{?\(\) => sendQueued\(false\)/);
  assert.match(source, /onClick=\{?\(\) => sendQueued\(true\)/);
  assert.match(source, /<ListPlus /);
  assert.match(source, /t\("chat\.queue"\)/);
  assert.match(source, /chat\.queueTitleMobile/);
  assert.match(source, /t\("chat\.interject"\)/);
  assert.match(source, /chat\.interjectTitleMobile/);
  assert.match(source, /chat\.interjectTitle/);
  assert.match(source, /chat\.runningDraftPlaceholderMobile/);
  assert.match(source, /chat\.runningDraftPlaceholder/);
  assert.match(source, /chat\.agentPlaceholderMobile/);
  assert.match(source, /t\("chat\.composerLabel"\)/);
  assert.match(source, /background: "transparent"/);
  assert.match(source, /border: "1px solid var\(--border\)"/);
  assert.match(source, /isStreaming \? \(\s*<div style=\{\{ display: "flex", alignItems: "center", gap: 8/);
});

test("busy Enter queues, Cmd/Ctrl+Enter interjects, empty-draft chord flushes the queue", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const start = source.indexOf("const sendQueued = useCallback");
  const end = source.indexOf("}, [value, attachedImages, onPromptWithStreamingBehavior", start);
  const sendQueued = source.slice(start, end);
  // "/" drafts always interject — pi executes extension commands immediately.
  assert.match(sendQueued, /onPromptWithStreamingBehavior\(msg, "steer", images\)/);
  assert.match(sendQueued, /const steer = accelerated \|\| !onFollowUp;/);
  assert.match(source, /const canSteerQueue = isStreaming/);
  assert.match(source, /if \(hasSendModifier && canSteerQueue\) \{\s*\n\s*onSteerAllQueued\?\.\(\)/);
  assert.match(source, /sendQueued\(accelerated\)/);
});

test("renders the compact composer with the standard Send button and no session controls", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        compact: true,
      }),
    ),
  );

  assert.match(html, /<textarea/);
  assert.match(html, />Send<\/button>/);
  assert.match(html, /aria-label="My question:"/);
  assert.doesNotMatch(html, /composer-workspace-hint/);

});

test("send shortcut can be switched between Enter and Cmd/Ctrl+Enter", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /menuConfirmShortcut = e\.key === "Enter" && !e\.shiftKey/);
  assert.match(source, /sendKeyMode === "ctrl-enter" \? hasSendModifier : \(!isMobile \|\| hasSendModifier\)/);
  assert.match(source, /sendKeyMode = "enter"/);
  assert.match(source, /const accelerated = sendKeyMode === "enter" && hasSendModifier;/);
});

test("IME grace does not swallow Cmd/Ctrl+Enter interject", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const start = source.indexOf("if (sendShortcut && (isComposing || recentlyComposed))");
  const end = source.indexOf("if (historyMenuOpen && !isComposing)", start);
  const guard = source.slice(start, end);
  assert.ok(start >= 0 && end > start, "IME send guard should exist");
  assert.match(guard, /accelerated/);
  assert.match(guard, /isComposing \|\| \(!accelerated && sendKeyMode === "enter"\)/);
});

test("wraps ArrowUp/ArrowDown file matches", () => {
  assert.equal(cycleListIndex(0, -1, 3), 2);
  assert.equal(cycleListIndex(2, 1, 3), 0);
  assert.equal(cycleListIndex(0, 1, 0), 0);
});

test("turns pasted HTML links into markdown", () => {
  assert.equal(
    replaceLinksWithMarkdown('<a href="https://example.com">Example</a>'),
    "[Example](https://example.com)",
  );
});

test("blocks a second builtin slash command while the first is pending", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /const \[builtinCommandPending, setBuiltinCommandPending\] = useState\(false\)/);
  assert.match(source, /if \(isStreaming \|\| builtinCommandPending\) return/);
  assert.match(source, /disabled=\{builtinCommandPending\}/);
});

test("sizes the @ file picker against the visible composer area", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /subscribeUpwardMenuMaxHeight/);
  assert.match(source, /ref=\{atMenuRef\}/);
  assert.match(source, /flex: 1, minHeight: 0, overflowY: "auto"/);
});

test("clears slash commands before waiting for a builtin handler", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const start = source.indexOf("const handleSend = useCallback");
  const end = source.indexOf("}, [value, sessionReferences, attachedFiles, attachedImages", start);
  const handleSend = source.slice(start, end);
  const clearAt = handleSend.indexOf("clearInput()");
  const awaitAt = handleSend.indexOf("await onBuiltinCommand");
  assert.ok(start >= 0 && end > start);
  assert.ok(clearAt >= 0, "handleSend should clear the composer");
  assert.ok(awaitAt >= 0, "handleSend should still wait for builtin commands");
  assert.ok(clearAt < awaitAt, "/compact must leave the input before compaction finishes");
});

test("# picker loads lazily once, filters sessions, inserts chips, and wraps all send paths", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /data-session-reference-menu/);
  assert.match(source, /data-session-reference-chips/);
  assert.match(source, /sessionsRequestedRef\.current = true/);
  assert.match(source, /if \(!hashTokenActive \|\| sessionsRequestedRef\.current\) return/);
  assert.match(source, /fetch\("\/api\/sessions"\)/);
  assert.match(source, /session\.name \?\? "".*session\.firstMessage.*session\.cwd/);
  assert.match(source, /\)\.slice\(0, 8\)/);
  assert.match(source, /canAddSessionReference\(sessionReferences, session\.id\)/);
  assert.match(source, /hashMenuOpen && hashQuery !== null && !isComposing/);
  assert.match(source, /applySessionCompletion\(hashMatches\[hashActiveIndex\]\)/);
  assert.match(source, /subscribeUpwardMenuMaxHeight\(menu, setHashMenuMaxHeight\)/);
  assert.match(source, /sessionReference\.remove/);
  assert.equal((source.match(/const msg = withAttachmentReferences\(withSessionReferences\(value\.trim\(\), sessionReferences\), attachedFiles\)/g) ?? []).length, 2);
  assert.ok(source.indexOf("data-session-reference-chips") < source.indexOf("<textarea"));
  const completion = source.slice(source.indexOf("const applySessionCompletion"), source.indexOf("// ── @ file autocomplete"));
  assert.match(completion, /setSessionReferences/);
  assert.doesNotMatch(completion, /sessionReferenceToken|withSessionReferences/);
  assert.match(source, /if \(referenceConflict\) return/);
});

test("reference chips survive draft storage, rekeying and composer remounts", () => {
  const key = "session-reference-draft";
  const nextKey = "session-reference-draft-next";
  const target = { id: "12345678-1234-1234-1234-123456789abc", title: "Old chat" };
  clearDraft(key);
  clearDraft(nextKey);
  setDraft(key, { value: "", images: [], sessionReferences: [target] });
  assert.deepEqual(getDraft(key).sessionReferences, [target]);
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ChatInput, {
    draftKey: key, isStreaming: false, onSend() {}, onAbort() {},
  })));
  assert.match(html, /data-session-reference-chips/);
  assert.match(html, /# Old chat/);
  assert.match(html, /aria-label="Remove reference: Old chat"/);
  assert.doesNotMatch(html, /<textarea[^>]*>[^<]*#session:/);
  setDraft(key, { value: "!echo hello", images: [], sessionReferences: [target] });
  const shellHtml = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ChatInput, {
    draftKey: key, isStreaming: false, onSend() {}, onAbort() {},
  })));
  assert.match(shellHtml, /Remove session references before running a shell command/);
  assert.match(shellHtml, /disabled=""[^>]*[^>]*aria-label="Send"/);
  assert.deepEqual(rekeyDraft(key, nextKey).sessionReferences, [target]);
  clearDraft(key);
  clearDraft(nextKey);
});

test("restored image attachments have separate preview and remove buttons", () => {
  const key = "image-preview-draft";
  clearDraft(key);
  setDraft(key, { value: "", images: [
    { data: "YWJj", mimeType: "image/png" },
    { data: "ZGVm", mimeType: "image/jpeg" },
  ] });
  try {
    const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      draftKey: key, isStreaming: false, onSend() {}, onAbort() {},
    })));
    assert.match(html, /aria-haspopup="dialog"[^>]*><img src="data:image\/png;base64,YWJj"/);
    assert.match(html, /aria-haspopup="dialog"[^>]*><img src="data:image\/jpeg;base64,ZGVm"/);
    assert.match(html, /aria-label="Remove attachment: Attached image 1"/);
    assert.match(html, /aria-label="Remove attachment: Attached image 2"/);
    assert.equal((html.match(/aria-haspopup="dialog"/g) ?? []).length, 2);
  } finally {
    clearDraft(key);
  }
});

test("one picker routes every file through the intake split", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  // No menu: clicking 附加 opens the single picker, and the split is internal.
  assert.match(source, /onClick=\{\(\) => fileInputRef\.current\?\.click\(\)\}/);
  assert.doesNotMatch(source, /attachment-menu|attachMenuOpen/);
  assert.match(source, /ref=\{fileInputRef\}[\s\S]*?multiple[\s\S]*?processAttachments\(files\)/);
  // The picker must not pre-filter by MIME; the split happens after the pick.
  const input = source.slice(source.indexOf("ref={fileInputRef}"), source.indexOf("/>", source.indexOf("ref={fileInputRef}")));
  assert.doesNotMatch(input, /accept=/);
  assert.match(source, /partitionAttachments\(files, \{ maxBytes: MAX_ATTACHMENT_FILE_BYTES \}\)/);
  assert.match(source, /if \(images\.length\) void processImageFiles\(images\)/);
  assert.match(source, /confirmReplace:/);
});

test("an upload in flight shows progress on the button and in a status row", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /const \[uploadingCount, setUploadingCount\] = useState\(0\)/);
  assert.match(source, /setUploadingCount\(uploads\.length\)/);
  assert.match(source, /finally \{ uploadBusyRef\.current = false; setUploadingCount\(0\); \}/);
  assert.match(source, /aria-busy=\{uploadingCount > 0\}/);
  assert.match(source, /uploadingCount > 0 \? <LoaderCircle className="attachment-spinner"/);
  assert.match(source, /className="attachment-progress" role="status" aria-live="polite"/);
  assert.match(source, /t\("chat\.uploadingAttachments", \{ count: uploadingCount \}\)/);
});

test("uploaded files become chips and are @-referenced only when sent", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  // The chip list mirrors `#` references: same wrapper shape, an X per chip.
  assert.match(source, /data-attachment-chips=""/);
  assert.match(source, /onClick=\{\(\) => removeAttachedFile\(file\)\}/);
  assert.match(source, /aria-label=\{t\("chat\.removeAttachment", \{ name: file\.name \}\)\}/);
  // Removing a chip deletes the file it uploaded.
  assert.match(source, /undoUploadedFiles\(file\.directory, \[file\.name\]\)/);
  // Nothing is written into the textarea at upload time; tokens are appended on send.
  assert.doesNotMatch(source, /buildAtMentionText/);
  assert.equal((source.match(/const msg = withAttachmentReferences\(/g) ?? []).length, 2);
  // Chips survive draft rekeying and reloads.
  assert.match(source, /attachments: attachedFiles/);
  assert.match(source, /getDraft\(draftKey\)\?\.attachments/);
});

test("uploaded references build @ tokens and strip cleanly", async () => {
  const { attachmentReference, stripAttachmentReferences, partitionAttachments, MAX_ATTACHMENT_FILE_BYTES } = await jiti.import("../lib/attachment-intake.ts");
  const { buildAtMentionText } = await jiti.import("../lib/file-fuzzy.ts");
  const references = ["/repo/a.txt", "/tmp/b file.txt"].map((path) => attachmentReference(path, "/repo").value);
  const tokens = references.map((path) => buildAtMentionText(path, false)).join("");
  assert.equal(tokens, '@a.txt @"/tmp/b file.txt" ');
  assert.equal(stripAttachmentReferences(`hello ${tokens}world`, references), "hello world");
  const tooLarge = { name: "big.txt", type: "text/plain", size: MAX_ATTACHMENT_FILE_BYTES + 1 };
  assert.deepEqual(partitionAttachments([tooLarge]).rejected.map((item) => item.name), ["big.txt"]);
});

test("re-uploading the same file does not stack duplicate chips", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /canAddAttachmentFile\(next, file\.path\)/);
  const { canAddAttachmentFile } = await jiti.import("../lib/attachment-intake.ts");
  const file = { id: "d:a", name: "a", directory: "/d", path: "/d/a", reference: "a" };
  assert.equal(canAddAttachmentFile([file], "/d/a"), false);
  assert.equal(canAddAttachmentFile([file], "/d/b"), true);
});
