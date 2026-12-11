import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const chatWindowSource = await readFile(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");
const chatInputSource = await readFile(new URL("../components/ChatInput.tsx", import.meta.url), "utf8");
const appShellSource = await readFile(new URL("../components/AppShell.tsx", import.meta.url), "utf8");

test("keeps the session event stream open through the idle grace window", () => {
  const finishSource = source.slice(
    source.indexOf("const finishPromptWithoutStream"),
    source.indexOf("const waitForPromptSettlement"),
  );
  const graceSource = source.slice(
    source.indexOf("const scheduleEventStreamClose"),
    source.indexOf("const finishPromptWithoutStream"),
  );
  const agentEndSource = source.slice(
    source.indexOf('case "agent_end"'),
    source.indexOf('case "agent_settled"'),
  );
  const agentStartSource = source.slice(
    source.indexOf('case "agent_start"'),
    source.indexOf('case "agent_end"'),
  );
  const agentSettledSource = source.slice(
    source.indexOf('case "agent_settled"'),
    source.indexOf('case "prompt_done"'),
  );
  const promptDoneSource = source.slice(
    source.indexOf('case "prompt_done"'),
    source.indexOf('case "prompt_error"'),
  );
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );

  assert.match(source, /const EVENT_STREAM_IDLE_GRACE_MS = 30_000/);
  assert.match(graceSource, /setTimeout\(\(\) => void checkServerIdle\(\), EVENT_STREAM_IDLE_GRACE_MS\)/);
  assert.match(graceSource, /fetch\(`\/api\/agent\/\$\{encodeURIComponent\(sid\)\}`\)/);
  assert.match(graceSource, /maintainEventsConnected\(sid, "passive"\)/);
  assert.match(finishSource, /scheduleEventStreamClose\(sid\)/);
  assert.doesNotMatch(finishSource, /closeEvents\(\)/);
  assert.doesNotMatch(agentEndSource, /closeEvents\(\)/);
  assert.match(agentStartSource, /cancelEventStreamGrace\(\)/);
  assert.match(source, /const settleAfterPersistedReload = useCallback\(async/);
  const persistedReloadSource = source.slice(
    source.indexOf("const settleAfterPersistedReload = useCallback"),
    source.indexOf("const waitForPromptSettlement"),
  );
  assert.ok(
    persistedReloadSource.indexOf("await loadSession(sid,") < persistedReloadSource.indexOf("settleUiStage()"),
    "completed runs must reload persisted messages before clearing the live stream",
  );
  assert.match(persistedReloadSource, /scheduleEventStreamClose\(sid\)/);
  assert.match(persistedReloadSource, /notify && wasRunning/);
  assert.match(agentSettledSource, /settleAfterPersistedReload\(sid/);
  assert.match(promptDoneSource, /settleAfterPersistedReload\(sid, runId/);
  assert.doesNotMatch(promptDoneSource, /void loadSession\(sid\)/);

  assert.match(agentSettledSource, /acceptsPromptGeneration\(event\)/);
  assert.match(promptDoneSource, /notifyPromptStage\(runId\)/);
  assert.doesNotMatch(promptDoneSource, /scheduleEventStreamClose\(sid\)/);
  assert.match(sendSource, /const definitivelyRejected = !promptRequestStarted/);
  assert.match(sendSource, /if \(!definitivelyRejected && sentSessionId\) \{[\s\S]*?waitForPromptSettlement/);
  assert.match(sendSource, /restoreSubmission\(message, images, composerDraftKey\);[\s\S]*?if \(sentSessionId\) \{[\s\S]*?reconcileAgentState\(sentSessionId\);[\s\S]*?return;[\s\S]*?\}[\s\S]*?closeEvents\(\)/);
  assert.doesNotMatch(
    sendSource,
    /rpcPromptPendingRef\.current = false;\s*agentRunningRef\.current = false;\s*closeEvents\(\)/,
  );
});

test("terminal SSE events are gated by the prompt generation captured at send", () => {
  const refsSource = source.slice(
    source.indexOf("const promptRunIdRef = useRef(0)"),
    source.indexOf("const optimisticUserMessageKeyRef"),
  );
  const agentEndSource = source.slice(
    source.indexOf('case "agent_end"'),
    source.indexOf('case "agent_settled"'),
  );
  const agentSettledSource = source.slice(
    source.indexOf('case "agent_settled"'),
    source.indexOf('case "prompt_done"'),
  );
  const promptDoneSource = source.slice(
    source.indexOf('case "prompt_done"'),
    source.indexOf('case "prompt_error"'),
  );
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );

  assert.match(refsSource, /lastPromptGenerationRef = useRef\(0\)/);
  assert.match(sendSource, /promptGeneration/);
  assert.match(sendSource, /lastPromptGenerationRef\.current = .*promptGeneration/);
  // Late terminal events from a previous run must not settle the current one.
  assert.match(agentEndSource, /acceptsPromptGeneration\(event\)/);
  assert.match(agentSettledSource, /acceptsPromptGeneration\(event\)/);
  assert.match(promptDoneSource, /acceptsPromptGeneration\(event\)/);
  assert.match(
    source.slice(source.indexOf("const handleAgentEvent = useCallback"), source.indexOf("const handleAgentEvent = useCallback") + 6_000),
    /const acceptsPromptGeneration = \(/,
  );
});

test("branch navigation awaits the server and reverts the leaf on failure", () => {
  const navigateSource = source.slice(
    source.indexOf("  const handleNavigate = useCallback"),
    source.indexOf("  const handleLeafChange = useCallback"),
  );
  const leafSource = source.slice(
    source.indexOf("  const handleLeafChange = useCallback"),
    source.indexOf("  const handleModelChange = useCallback"),
  );

  assert.match(navigateSource, /await sendAgentCommand<[^>]+>\(sid, \{ type: "navigate_tree", targetId: entryId \}\)/);
  assert.match(navigateSource, /catch \(error\) \{[\s\S]*?return;?[\s\S]*?\}/);
  assert.ok(
    navigateSource.indexOf("setActiveLeafId(entryId)") > navigateSource.indexOf("navigate_tree"),
    "leaf must switch only after the server accepted the navigation",
  );
  assert.match(leafSource, /sessionRunningRef\.current/);
  assert.match(leafSource, /await sendAgentCommand<[^>]+>\(sid, \{ type: "navigate_tree", targetId: leafId \}\)/);
  assert.ok(
    leafSource.indexOf("navigate_tree") < leafSource.indexOf("setActiveLeafId(leafId)"),
    "live leaf switch must navigate before changing local state",
  );
  assert.match(leafSource, /return loadContext\(sid, leafId, liveLevel, liveModel\)/);
});

test("reloads the session when the tab becomes visible after a turn", () => {
  const recoverySource = source.slice(
    source.indexOf("  // Recovery net for missed SSE events"),
    source.indexOf("  useEffect(() => {\n    agentRunningRef.current = agentRunning"),
  );
  assert.match(recoverySource, /visibilitychange/);
  assert.match(recoverySource, /pageshow/);
  assert.match(recoverySource, /else void loadSession\(sid\)/);
  assert.match(recoverySource, /agentRunning\s*\?\s*setInterval\(sync, AGENT_STATE_RECONCILE_MS\)/);
});

test("existing sessions keep their model-based thinking fallback while new sessions read the default", () => {
  assert.match(source, /function desiredThinkingLevel\(/);
  assert.match(source, /highestThinkingLevel/);
  assert.match(source, /resolveSessionThinkingLevel\(\{ persisted, promoted, fallback \}\)/);
  assert.match(source, /initialThinkingLevelsRef\.current = d\.initialThinkingLevels \?\? \{\}/);
  assert.doesNotMatch(source, /thinkingLevelOverrideRef\.current = next/);
  assert.match(source, /type: "set_thinking_level", level: desired/);
});

test("session selection resets stale thinking while preserving its own draft promotion", () => {
  const selection = source.slice(source.indexOf("    const previousId = loadedSessionIdRef.current;"), source.indexOf("    if (previousId) {", source.indexOf("    const previousId = loadedSessionIdRef.current;")));
  assert.match(selection, /newSessionPromotedRef\.current && sessionIdRef\.current === sid/);
  assert.match(selection, /thinkingSelectionGenRef\.current \+= 1/);
  assert.match(selection, /thinkingLevelOverrideRef\.current = null/);
  assert.match(selection, /if \(!ownPromotion\) \{[\s\S]*?setThinkingLevel\("auto"\)/);
});

test("branch context and model refresh respect the current session's thinking source", () => {
  const context = source.slice(source.indexOf("const loadContext = useCallback"), source.indexOf("const loadOlderHistory = useCallback"));
  const models = source.slice(source.indexOf("const loadModels = useCallback"), source.indexOf("const handleBuiltinSlashCommand"));
  assert.match(context, /contextGen !== contextLoadGenRef\.current/);
  assert.match(context, /resolveSessionThinkingLevel\(\{ live: liveLevel, persisted, promoted, fallback \}\)/);
  assert.match(context, /model: selectedModel/);
  assert.match(models, /signal\?\.aborted \|\| requestGen !== modelLoadGenRef\.current \|\| modelCwdRef\.current !== modelCwd/);
  assert.match(models, /thinkingSourceRef\.current === "pending" \|\| thinkingSourceRef\.current === "fallback"/);
  assert.doesNotMatch(models, /thinkingSourceRef\.current = "live"/);
});

test("late history and state responses cannot revert a user-selected thinking level", () => {
  const load = source.slice(source.indexOf("const loadSession = useCallback"), source.indexOf("const loadOlderHistory = useCallback"));
  const change = source.slice(source.indexOf("const handleThinkingLevelChange = useCallback"), source.indexOf("const handleToolPresetChange = useCallback"));
  assert.match(load, /const userChangeGen = thinkingUserChangeGenRef\.current/);
  assert.match(load, /userChangeGen === thinkingUserChangeGenRef\.current && thinkingSourceRef\.current !== "user"/);
  assert.match(load, /if \(userChangeGen === thinkingUserChangeGenRef\.current\) \{[\s\S]*?resolveSessionThinkingLevel\(\{ live: liveLevel/);
  assert.match(change, /const userChangeGen = \+\+thinkingUserChangeGenRef\.current/);
  assert.match(change, /thinkingUserChangeGenRef\.current \+= 1;[\s\S]*?thinkingSourceRef\.current = "live"/);
  assert.match(change, /catch \(e\) \{[\s\S]*?thinkingSourceRef\.current = previousSource;[\s\S]*?setThinkingLevel\(previousLevel\);[\s\S]*?loadSession\(targetSid, false, true\)/);
});

test("session changes reset per-session SSE counters without dropping promoted prompt echoes", () => {
  const start = source.indexOf("const ownPromotion = Boolean(");
  const effect = source.slice(start, source.indexOf("if (previousId)", start));
  assert.match(effect, /if \(!ownPromotion\) \{[\s\S]*?lastPromptGenerationRef\.current = 0;[\s\S]*?optimisticUserMessageKeyRef\.current = null/);
});

test("failed model changes and abandoned navigation models allow live reconciliation", () => {
  const model = source.slice(source.indexOf("const handleModelChange = useCallback"), source.indexOf("const handleThinkingLevelChange = useCallback"));
  assert.match(model, /const abandonSwitch = \(\) => \{[\s\S]*?setCurrentModelOverride\(previousOverride\)/);
  assert.match(model, /loadSessionGenRef\.current \+= 1;[\s\S]*?modelSwitchPendingRef\.current = true/);
  assert.match(model, /thinkingSourceRef\.current = "fallback";[\s\S]*?await loadSession\(sid, false, true\)/);
});

test("late prompt acknowledgments and idle watchers cannot touch a different session", () => {
  const send = source.slice(source.indexOf("const handleSend = useCallback"), source.indexOf("const executeBash = useCallback"));
  const settle = source.slice(source.indexOf("const finishPromptWithoutStream = useCallback"), source.indexOf("const waitForBashSettlement = useCallback"));
  assert.match(send, /if \(sessionIdRef\.current !== sid \|\| thinkingSelectionGenRef\.current !== submissionSelectionGen\) return;[\s\S]*?lastPromptGenerationRef\.current = promptResult\.promptGeneration/);
  assert.match(send, /if \(sessionIdRef\.current !== session\.id \|\| thinkingSelectionGenRef\.current !== submissionSelectionGen\) return;[\s\S]*?lastPromptGenerationRef\.current = promptResult\.promptGeneration/);
  assert.match(settle, /if \(promptRunIdRef\.current !== runId \|\| sid !== sessionIdRef\.current\) return/g);
  assert.match(settle, /if \(sessionIdRef\.current !== sid \|\| \(runId !== undefined && promptRunIdRef\.current !== runId\)\) return/);
});

test("branch clicks during active generation leave the selected branch unchanged", () => {
  const navigate = source.slice(source.indexOf("const handleNavigate = useCallback"), source.indexOf("const handleLeafChange = useCallback"));
  const leaf = source.slice(source.indexOf("const handleLeafChange = useCallback"), source.indexOf("const applyDesiredThinkingLevel = useCallback"));
  for (const handler of [navigate, leaf]) {
    assert.match(handler, /if \(agentRunningRef\.current \|\| rpcPromptPendingRef\.current \|\| sdkAgentActiveRef\.current\) \{[\s\S]*?return;/);
    assert.match(handler, /contextLoadGenRef\.current \+= 1/);
  }
});

test("live thinking events and cold branch activation follow the selected session", () => {
  const events = source.slice(source.indexOf("const handleAgentEvent = useCallback"), source.indexOf("const handleSend = useCallback"));
  const send = source.slice(source.indexOf("const handleSend = useCallback"), source.indexOf("const executeBash = useCallback"));
  const leaf = source.slice(source.indexOf("const handleLeafChange = useCallback"), source.indexOf("const applyDesiredThinkingLevel = useCallback"));
  assert.match(events, /case "thinking_level_changed":/);
  assert.match(events, /thinkingSourceRef\.current = "live";\s*setThinkingLevel\(event\.level/);
  assert.match(leaf, /pendingBranchActivationRef\.current = leafId && liveLevel === undefined \? \{ sid, leafId \} : null/);
  assert.match(send, /const pendingSelection = pendingBranchSelectionRef\.current;[\s\S]*?const ready = await pendingSelection;[\s\S]*?if \(!ready/);
  const activation = send.indexOf("const pendingBranch = pendingBranchActivationRef.current");
  assert.ok(activation > send.indexOf("await ensureActiveRuntime(session.id, true)"));
  assert.ok(activation < send.indexOf('type: "prompt"', activation));
  assert.match(send.slice(activation), /type: "navigate_tree", targetId: pendingBranch\.leafId/);
  assert.match(send.slice(activation), /thinkingUserChangeGenRef\.current \+= 1/);
  assert.match(send.slice(activation), /sessionModelRef\.current = navigation\.model/);
});

test("a rejected submission preserves a different run reported by the server", () => {
  const reconcileSource = source.slice(
    source.indexOf("  const reconcileAgentState = useCallback"),
    source.indexOf("  // Recovery net for missed SSE events"),
  );

  assert.match(reconcileSource, /sessionIdRef\.current !== sid/);
  assert.match(reconcileSource, /if \(busy\) \{[\s\S]*?sdkAgentActiveRef\.current = Boolean\(state\.isStreaming\)/);
  assert.match(reconcileSource, /rpcPromptPendingRef\.current = Boolean\(state\.isPromptRunning\)/);
  assert.match(reconcileSource, /if \(busy\) \{[\s\S]*?maintainEventsConnected\(sid, "active"\)/);
  assert.match(reconcileSource, /if \(!agentRunningRef\.current\) return;[\s\S]*?finishPromptWithoutStream/);
  assert.ok(
    reconcileSource.indexOf("state?.contextUsage") < reconcileSource.indexOf("if (busy)"),
    "context usage must update while a run is still busy",
  );
});

test("context usage refreshes from assistant completions and live agent state", () => {
  const loadSource = source.slice(
    source.indexOf("  const loadSession = useCallback"),
    source.indexOf("  const loadTools = useCallback"),
  );
  const messageEndSource = source.slice(
    source.indexOf('case "message_end"'),
    source.indexOf('case "tool_execution_start"'),
  );
  const agentEndSource = source.slice(
    source.indexOf('case "agent_end"'),
    source.indexOf('case "agent_settled"'),
  );
  const historyRefreshSource = source.slice(
    source.indexOf("  // Read-only history mode:"),
    source.indexOf("  useEffect(() => {\n    onSystemPromptChange"),
  );

  assert.match(loadSource, /includeState = false/);
  assert.match(loadSource, /fetch\(`\/api\/sessions\/\$\{encodeURIComponent\(sid\)\}\/state`\)/);
  assert.match(messageEndSource, /contextUsageFromAssistant\(usage, prev\?\.contextWindow \?\? 0, completed\.stopReason\)/);
  const messageUpdateSource = source.slice(
    source.indexOf('case "message_update"'),
    source.indexOf('case "message_end"'),
  );
  assert.match(messageUpdateSource, /contextUsageFromAssistant\(usage, prev\?\.contextWindow \?\? 0\)/);
  assert.match(source, /case "ui_prompt_start"/);
  assert.match(source, /kind: "waiting_user"/);
  assert.ok(
    agentEndSource.indexOf("d.state?.contextUsage") < agentEndSource.indexOf("promptRunIdRef.current !== finishingRunId"),
    "agent_end must apply context usage before the run-generation gate",
  );
  assert.match(historyRefreshSource, /loadSession\(session\.id, false, false\)/);
  assert.match(source, /loadSession\(sid, true, !opts\.readOnlyHistory, true, true\)/);
  assert.match(source, /loadedSessionIdRef/);
  assert.match(source, /\[session\?\.id\]/);
  assert.match(source, /from "@\/lib\/conversation-context"/);
  assert.match(loadSource, /history: "transcript"/);
  assert.equal((source.match(/history: "transcript"/g) ?? []).length, 3);
  assert.match(loadSource, /limit: String\(SESSION_MESSAGE_WINDOW\)/);
  assert.match(source, /const loadOlderHistory = useCallback/);
  assert.match(source, /res\.status === 409/);
  assert.match(source, /void loadSession\(sid\)/);
  assert.match(source, /activeLeafIdRef\.current/);
  assert.match(source, /\/api\/sessions\/\$\{encodeURIComponent\(sid\)\}\/context\?/);
  assert.match(source, /mergeWindowedHistory/);
  assert.match(chatWindowSource, /loadOlderHistory\(\)\.then/);
  assert.match(chatWindowSource, /historyHasMore/);
  assert.match(chatWindowSource, /createSentinelPagingState/);
  assert.match(chatWindowSource, /runSentinelEvent\(\{ type: "observer", intersecting: entry\.isIntersecting \}\)/);
});

test("new-session promotion rekeys drafts before publishing the real session", () => {
  const promoteSource = source.slice(
    source.indexOf("  const promoteNewSession = useCallback"),
    source.indexOf("  const ensureNewSession = useCallback"),
  );

  assert.match(promoteSource, /draftKeyAliasesRef\.current\.set\(provisionalDraftKey, sid\)/);
  assert.match(promoteSource, /input\.rekeyDraft\(provisionalDraftKey, sid\)/);
  assert.ok(
    promoteSource.indexOf("input.rekeyDraft(provisionalDraftKey, sid)")
      < promoteSource.indexOf("onSessionCreated?.({"),
  );
  assert.match(promoteSource, /}, provisionalDraftKey\)/);
  assert.match(chatWindowSource, /draftKey=\{session\?\.id \?\? newSessionDraftKey \?\? undefined\}/);
});

test("fresh sessions restore the preferred tool preset without overriding existing sessions", () => {
  const preferenceSource = source.slice(
    source.indexOf("  const setToolPresetState"),
    source.indexOf("  const scrollToBottom"),
  );
  const loadToolsSource = source.slice(
    source.indexOf("  const loadTools = useCallback"),
    source.indexOf("  const promoteNewSession"),
  );
  const changeSource = source.slice(
    source.indexOf("  const handleToolPresetChange = useCallback"),
    source.indexOf("  const scrollUserMsgToTop"),
  );

  assert.match(
    preferenceSource,
    /useLayoutEffect\(\(\) => \{\s*if \(!isNew \|\| sessionIdRef\.current\) return;\s*setToolPresetState\(getPreferredToolPreset\(\)\)/,
  );
  assert.match(changeSource, /setPreferredToolPreset\(preset\)/);
  assert.match(changeSource, /sendAgentCommand\(sid, \{ type: "set_tools", toolNames \}\)/);
  assert.doesNotMatch(loadToolsSource, /setPreferredToolPreset/);
});

test("submission recovery updates live refs before a possible session rekey", () => {
  const restoreMethod = chatInputSource.slice(
    chatInputSource.indexOf("    restoreSubmission(text:"),
    chatInputSource.indexOf("    insertText(text:"),
  );

  assert.ok(
    restoreMethod.indexOf("valueRef.current = restoredDraft.value")
      < restoreMethod.indexOf("setValue((current) =>"),
  );
  assert.ok(
    restoreMethod.indexOf("attachedImagesRef.current = restoredImages")
      < restoreMethod.indexOf("setAttachedImages((current) =>"),
  );
});

test("stale fresh-session completion cannot replace the active composer", () => {
  const cwdChangeSource = appShellSource.slice(
    appShellSource.indexOf("  const handleCwdChange = useCallback"),
    appShellSource.indexOf("  const handleSelectSession = useCallback"),
  );
  const newSessionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleNewSession = useCallback"),
    appShellSource.indexOf("  // Global keyboard shortcuts"),
  );
  const createdSource = appShellSource.slice(
    appShellSource.indexOf("  const handleSessionCreated = useCallback"),
    appShellSource.indexOf("  const handleAgentEnd = useCallback"),
  );

  assert.match(newSessionSource, /const draftKey = `new:\$\{sessionId\}:\$\{cwd\}`/);
  assert.match(newSessionSource, /activeNewSessionDraftKeyRef\.current = draftKey/);
  assert.match(createdSource, /activeNewSessionDraftKeyRef\.current !== sourceDraftKey/);
  assert.match(cwdChangeSource, /const currentFreshCwd = newSessionCwd \?\? activeCwd/);
  assert.match(
    cwdChangeSource,
    /currentProject === newProject\s*&& \(selectedSession !== null \|\| currentFreshCwd === cwd\)/,
  );
  assert.match(cwdChangeSource, /if \(currentProject !== newProject\) \{[\s\S]*?setFileTabs\(\[\]\)/);
  assert.match(
    appShellSource,
    /useLayoutEffect\(\(\) => \{\s*activeNewSessionDraftKeyRef\.current = newSessionDraftKey;/,
  );
  assert.ok(
    createdSource.indexOf("activeNewSessionDraftKeyRef.current !== sourceDraftKey")
      < createdSource.indexOf("setSelectedSession(session)"),
  );
});

test("switching sessions reloads without remounting ChatWindow", () => {
  const selectSource = appShellSource.slice(
    appShellSource.indexOf("  const handleSelectSession = useCallback"),
    appShellSource.indexOf("  // ---- Subagent tree"),
  );
  assert.doesNotMatch(selectSource, /setSessionKey/);
  assert.match(source, /const loadSession = useCallback\(async \(sid: string, showLoading = false, includeState = false, followCurrentLeaf = false, replaceHistory = false\)/);
  assert.match(source, /const merged = replaceHistory\s+\? \{ items: d\.context\.messages, entryIds: incomingIds \}/);
  assert.match(source, /loadSession\(sid, true, !opts\.readOnlyHistory, true, true\)/);
  const selection = source.slice(
    source.indexOf("    sessionIdRef.current = sid;\n    activeLeafIdRef.current = null;"),
    source.indexOf("  // Read-only history mode:"),
  );
  assert.doesNotMatch(selection, /replaceMessages\(\[\]\)/);
  assert.match(selection, /if \(!ownPromotion\) messagesRef\.current = \[\]/);
  assert.match(source, /if \(loadedSessionIdRef\.current === sid\) return/);
});

test("abandoned fresh-session drafts are cleared and cannot be recreated by late rejection", () => {
  const restoreSource = source.slice(
    source.indexOf("  const restoreSubmission = useCallback"),
    source.indexOf("  const sessionStats = useMemo"),
  );
  const mountSource = source.slice(
    source.indexOf("  // Load session on mount"),
    source.indexOf("  useEffect(() => {\n    onSystemPromptChange"),
  );

  assert.match(restoreSource, /!sessionHookMountedRef\.current[\s\S]*?!newSessionPromotedRef\.current/);
  assert.match(mountSource, /const abandonedDraftKey = isNew \? newSessionDraftKey : null/);
  assert.match(mountSource, /clearDraft\(abandonedDraftKey\)/);
});

test("streaming submissions cannot be stranded in an idle direct queue", () => {
  const queueSource = source.slice(
    source.indexOf("  // Let AgentSession.prompt decide atomically"),
    source.indexOf("  const handleAbortCompaction"),
  );

  assert.match(queueSource, /type: "prompt"/);
  assert.match(queueSource, /streamingBehavior: behavior/);
  assert.match(queueSource, /if \(isPromptRejectedError\(e\)\) restore\(\)/);
  assert.doesNotMatch(queueSource, /type: "steer"/);
  assert.doesNotMatch(queueSource, /type: "follow_up"/);
});

test("post-accept prompt errors do not duplicate the user submission", () => {
  const promptErrorSource = source.slice(
    source.indexOf('case "prompt_error"'),
    source.indexOf('case "extension_error"'),
  );

  assert.match(promptErrorSource, /addNotice/);
  assert.doesNotMatch(promptErrorSource, /restoreSubmission/);
});

test("delegates event stream readiness and hides an empty agent phase", () => {
  const ensureSource = source.slice(
    source.indexOf("const ensureEventsConnected"),
    source.indexOf("const respondToExtensionUi"),
  );

  assert.match(source, /new AgentEventConnection\(\{/);
  assert.match(source, /shouldMaintain: \(sid, mode\)[\s\S]*?sessionIdRef\.current === sid/);
  assert.match(ensureSource, /eventConnectionRef\.current!\.ensureConnected\(sid, \{ mode, force \}\)/);
  assert.match(ensureSource, /ensureEventsConnected\(sid, "active", force\)/);
  assert.match(ensureSource, /eventConnectionRef\.current!\.maintain\(sid, mode\)/);
  assert.match(source, /await ensureActiveRuntime\(sid, true\)/);
  assert.match(source, /await ensureActiveRuntime\(session\.id, true\)/);
  assert.match(source, /events\?mode=\$\{mode\}/);
  assert.match(chatWindowSource, /const hasStreamingContent = Boolean\(streamState\.streamingMessage\?\.content\.length\)/);
  assert.match(chatWindowSource, /streamState\.isStreaming && hasStreamingContent && streamState\.streamingMessage/);
  assert.match(chatWindowSource, /agentRunning && !hasStreamingContent && agentPhase/);
  assert.match(chatWindowSource, /return null;/);
});

test("extension UI responses do not activate a vanished runtime", () => {
  const extensionResponse = source.slice(
    source.indexOf("const respondToExtensionUi"),
    source.indexOf("const runExtensionCommand"),
  );
  assert.match(extensionResponse, /type: "extension_ui_response"/);
  assert.match(extensionResponse, /type: "extension_ui_input"/);
  assert.doesNotMatch(extensionResponse, /ensureActiveRuntime/);
});

test("runtime commands upgrade the passive observer before posting", () => {
  const commands = source.slice(
    source.indexOf("const loadSlashCommands"),
    source.indexOf("const scrollUserMsgToTop"),
  );
  assert.match(commands, /await ensureActiveRuntime\(sid\);[\s\S]*?type: "get_commands"/);
  assert.match(commands, /await ensureActiveRuntime\(sid\);[\s\S]*?type: "compact"/);
  assert.match(commands, /await ensureActiveRuntime\(sid\);[\s\S]*?type: "set_tools"/);
});

test("uses one absolute agent-readiness deadline instead of a five-second transport deadline", () => {
  assert.match(source, /EVENT_STREAM_READY_TIMEOUT_MS = 60_000/);
  assert.doesNotMatch(source, /EVENT_STREAM_OPEN_TIMEOUT_MS/);
});

test("keeps historical session browsing passive and upgrades known live runs", () => {
  assert.match(source, /sessionRunning\?: boolean/);
  const maintenanceSource = source.slice(
    source.indexOf("  // Normal history gets a passive"),
    source.indexOf("  const respondToExtensionUi"),
  );
  assert.match(maintenanceSource, /eventStreamDemandRef\.current \? "active" : "passive"/);
  assert.match(maintenanceSource, /maintainEventsConnected\(sid, eventStreamDemandRef\.current \? "active" : "passive"\)/);
  assert.match(maintenanceSource, /getSessionLeaseHeartbeatMs\(\)/);
  assert.match(source, /mode === "passive" \|\| eventStreamDemandRef\.current/);
  assert.match(source, /ensureActiveRuntime/);
  assert.match(source, /maintainEventsConnected\(sid, "passive"\)/);
  assert.doesNotMatch(source, /void connectEvents\(/);
  assert.match(chatWindowSource, /sessionRunning\?: boolean/);
  assert.match(chatWindowSource, /session, sessionRunning, newSessionCwd/);
  assert.match(appShellSource, /runningSessionIds\.has\(selectedSession\.id\)/);
  assert.match(appShellSource, /onRunningSessionIdsChange=\{handleRunningSessionIdsChange\}/);
});

test("restoring a running session does not clear an SSE snapshot", () => {
  const mountSource = source.slice(
    source.indexOf("  // Load session on mount"),
    source.indexOf("  useEffect(() => {\n    onSystemPromptChange"),
  );

  assert.match(mountSource, /dispatch\(\{ type: "resume" \}\)/);
  assert.doesNotMatch(mountSource, /dispatch\(\{ type: "start" \}\)/);
});

test("keeps in-flight tool results across an SSE reconnect", () => {
  const endSource = source.slice(
    source.indexOf('case "tool_execution_end"'),
    source.indexOf('case "queue_update"'),
  );
  assert.match(endSource, /setActiveToolResults/);
  assert.match(source, /activeToolResults/);
  assert.match(chatWindowSource, /for \(const result of activeToolResults\)/);
  assert.match(chatWindowSource, /toolResults=\{toolResultsMap\}/);
});

test("shows the latest streamed tool execution progress in the running phase", () => {
  const updateSource = source.slice(
    source.indexOf('case "tool_execution_update"'),
    source.indexOf('case "tool_execution_end"'),
  );

  assert.match(updateSource, /getToolExecutionProgress\(event\.partialResult\)/);
  assert.match(updateSource, /tools: \[\.\.\.tools\.filter\([\s\S]*, updated\]/);
  assert.match(chatWindowSource, /if \(latest\?\.progress\)/);
  assert.match(chatWindowSource, /chat\.runningNamedTool[\s\S]*latest\.progress/);
});

test("keeps one reducer-owned assistant partial and consumes Pi JSON deltas", () => {
  const connectedSource = source.slice(
    source.indexOf('case "connected"'),
    source.indexOf('case "agent_start"'),
  );
  const streamSource = source.slice(
    source.indexOf('case "message_start"'),
    source.indexOf('case "message_end"'),
  );
  const messageEndSource = source.slice(
    source.indexOf('case "message_end"'),
    source.indexOf('case "tool_execution_start"'),
  );

  assert.match(source, /streamReducer,[\s\S]*type ClientAssistantMessageEvent/);
  assert.doesNotMatch(source, /streamingMessageRef/);
  assert.match(connectedSource, /dispatch\(\{ type: "end" \}\)/);
  assert.match(connectedSource, /event\.isStreaming === true/);
  assert.match(connectedSource, /agentRunningRef\.current = true/);
  assert.match(streamSource, /msg\?\.role === "assistant"[\s\S]*dispatch\(\{ type: "snapshot", message: msg \}\)/);
  assert.match(streamSource, /event\.assistantMessageEvent as ClientAssistantMessageEvent/);
  assert.match(streamSource, /dispatch\(\{ type: "delta", event: delta \}\)/);
  assert.match(streamSource, /delta\.type !== "toolcall_start" && delta\.type !== "toolcall_delta"/);
  assert.doesNotMatch(streamSource, /case "message_delta"/);
  assert.match(messageEndSource, /const completed = event\.message as AgentMessage/);
  assert.match(messageEndSource, /normalizeToolCalls\(completed\)/);
  assert.match(messageEndSource, /dispatch\(\{ type: "end" \}\)/);
  assert.doesNotMatch(messageEndSource, /streamState\.streamingMessage/);
  assert.doesNotMatch(source, /messagesRef\.current = messages/);
});

test("commits the live assistant before a post-turn reload can drop it", () => {
  const agentEndSource = source.slice(
    source.indexOf('case "agent_end"'),
    source.indexOf('case "agent_settled"'),
  );
  const loadSource = source.slice(
    source.indexOf("  const loadSession = useCallback"),
    source.indexOf("  const loadTools = useCallback"),
  );
  const settleSource = source.slice(
    source.indexOf("  const settleUiStage = useCallback"),
    source.indexOf("  const notifyPromptStage = useCallback"),
  );
  assert.match(source, /const commitLiveAssistant = useCallback/);
  assert.match(source, /function hasPersistableAssistantContent\(message: AgentMessage \| null \| undefined\)/);
  assert.match(source, /!persistThinkingOnly && !hasPersistableAssistantContent\(live\)/);
  assert.match(source, /streamStateRef\.current\.streamingMessage/);
  assert.ok(
    agentEndSource.indexOf("commitLiveAssistant()") < agentEndSource.indexOf('dispatch({ type: "end" })'),
    "agent_end must keep the live assistant in messages before clearing the stream",
  );
  assert.ok(
    loadSource.indexOf("commitLiveAssistant()") < loadSource.indexOf("mergeWindowedHistory"),
    "loadSession must merge against the live tail",
  );
  assert.ok(
    settleSource.indexOf("commitLiveAssistant()") < settleSource.indexOf('dispatch({ type: "end" })'),
    "settling must keep the live assistant before the stream is cleared",
  );
  assert.doesNotMatch(agentEndSource, /loadSession\(/);
  assert.match(loadSource, /loadSessionGenRef/);
  assert.match(loadSource, /gen !== loadSessionGenRef\.current/);
});

function callbackBody(name) {
  const start = source.indexOf(`  const ${name} = useCallback(`);
  assert.notEqual(start, -1);
  const bodyStart = source.indexOf("=> {", start) + 4;
  const bodyEnd = source.indexOf("\n  }, [", bodyStart);
  assert.notEqual(bodyEnd, -1);
  return source.slice(bodyStart, bodyEnd);
}

function persistedSettlementHarness() {
  const calls = [];
  let resolveReload;
  const bindings = {
    promptRunIdRef: { current: 7 },
    sessionIdRef: { current: "session-a" },
    thinkingSelectionGenRef: { current: 2 },
    agentLifecycleGenerationRef: { current: 3 },
    sdkAgentActiveRef: { current: false },
    rpcPromptPendingRef: { current: false },
    loadSession: (...args) => {
      calls.push(["load", ...args]);
      return new Promise((resolve) => { resolveReload = resolve; });
    },
    settleUiStage: () => { calls.push(["settle"]); return true; },
    setIsCompacting: (value) => calls.push(["compacting", value]),
    refreshContextUsage: (sid) => calls.push(["context", sid]),
    scheduleEventStreamClose: (sid) => calls.push(["grace", sid]),
    onAgentEnd: () => calls.push(["notify"]),
  };
  const settle = new Function(
    ...Object.keys(bindings),
    `return async (sid, runId, notify = false) => {${callbackBody("settleAfterPersistedReload")}};`,
  )(...Object.values(bindings));
  return { bindings, calls, settle, finishReload: () => resolveReload() };
}

test("persisted settlement waits for the current leaf before clearing and notifying", async () => {
  const h = persistedSettlementHarness();
  const pending = h.settle("session-a", 7, true);
  assert.deepEqual(h.calls, [["load", "session-a", false, false, true]]);
  h.finishReload();
  await pending;
  assert.deepEqual(h.calls.slice(1), [
    ["settle"], ["compacting", false], ["context", "session-a"],
    ["grace", "session-a"], ["notify"],
  ]);
});

test("stale persisted settlements perform no history request", async () => {
  for (const [sid, runId] of [["session-b", 7], ["session-a", 6]]) {
    const h = persistedSettlementHarness();
    await h.settle(sid, runId, true);
    assert.deepEqual(h.calls, []);
  }
});

test("slow persisted settlements leave newer runs, selections, and extension stages active", async () => {
  for (const [ref, next] of [
    ["promptRunIdRef", 8],
    ["sessionIdRef", "session-b"],
    ["thinkingSelectionGenRef", 4],
    ["agentLifecycleGenerationRef", 4],
    ["sdkAgentActiveRef", true],
    ["rpcPromptPendingRef", true],
  ]) {
    const h = persistedSettlementHarness();
    const pending = h.settle("session-a", 7, true);
    h.bindings[ref].current = next;
    h.finishReload();
    await pending;
    assert.deepEqual(h.calls, [["load", "session-a", false, false, true]], ref);
  }
});

test("persisted reloads fence history, state, and loading errors to the selected run", () => {
  const load = source.slice(source.indexOf("  const loadSession = useCallback"), source.indexOf("  const refreshContextUsage"));
  assert.equal((load.match(/runId !== promptRunIdRef\.current/g) ?? []).length, 2);
  assert.match(load, /catch \(e\) \{\s*if \(gen === loadSessionGenRef\.current && runId === promptRunIdRef\.current && selectionGen === thinkingSelectionGenRef\.current && sessionIdRef\.current === sid\) \{\s*setError/);
  assert.match(load, /finally \{\s*if \(!messagesLoaded && gen === loadSessionGenRef\.current && selectionGen === thinkingSelectionGenRef\.current && sessionIdRef\.current === sid\) setLoading\(false\)/);
});

test("terminal generation gates preserve a newer agent's active flag", () => {
  const settled = source.slice(source.indexOf('case "agent_settled"'), source.indexOf('case "prompt_done"'));
  assert.ok(settled.indexOf("acceptsPromptGeneration(event)") < settled.indexOf("sdkAgentActiveRef.current = false"));
});

test("empty live thinking is discarded while meaningful assistant content survives", () => {
  const start = source.indexOf("function hasPersistableAssistantContent(");
  const body = source.slice(source.indexOf("{", start) + 1, source.indexOf("\n}", start));
  const hasContent = new Function("message", body);
  assert.equal(hasContent(null), false);
  assert.equal(hasContent({ role: "user", content: "hello" }), false);
  assert.equal(hasContent({ role: "assistant", content: [] }), false);
  assert.equal(hasContent({ role: "assistant", content: [{ type: "thinking", thinking: " \n " }] }), false);
  for (const block of [
    { type: "thinking", thinking: "reasoning" },
    { type: "text", text: "answer" },
    { type: "toolCall", name: "read" },
  ]) {
    assert.equal(hasContent({ role: "assistant", content: [block] }), true);
  }
});

test("replacement and merged transcript pages retain the anchor of their actual head", () => {
  const start = source.indexOf("      const merged = replaceHistory");
  const end = source.indexOf("      setActiveLeafId(d.leafId)", start);
  const apply = new Function(
    "replaceHistory", "d", "messagesRef", "entryIdsRef", "mergeWindowedHistory", "setData",
    `const incomingIds = d.context.entryIds ?? []; ${source.slice(start, end)}`,
  );
  const incoming = { context: { messages: ["tail"], entryIds: ["tail-id"] }, headAnchored: true };
  for (const [replace, head, expected] of [
    [false, "old-id", false], [false, "tail-id", true], [true, "old-id", true],
  ]) {
    let result;
    apply(replace, incoming, { current: ["old"] }, { current: ["old-id"] },
      () => ({ items: ["old", "tail"], entryIds: [head, "tail-id"] }),
      (update) => { result = update({ headAnchored: false }); });
    assert.equal(result.headAnchored, expected);
  }
  assert.match(source, /current\?\.sessionId === sid \? \{ \.\.\.current, headAnchored: d\.headAnchored \} : current/);
  assert.match(source, /history: "transcript",\s*limit: String\(SESSION_MESSAGE_WINDOW\)/);
});

test("plays the enabled sound once for each extension dialog", () => {
  assert.match(chatWindowSource, /soundedExtensionDialogIdRef = useRef<string \| null>\(null\)/);
  assert.match(
    chatWindowSource,
    /soundedExtensionDialogIdRef\.current === extensionDialog\.id/,
  );
  assert.match(chatWindowSource, /soundedExtensionDialogIdRef\.current = extensionDialog\.id/);
  assert.match(chatWindowSource, /playDoneSoundRef\.current\(\)/);
});

test("routes blocking extension requests through deduplicated browser attention notifications", () => {
  const completionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAgentEnd = useCallback"),
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
  );
  const extensionRequestSource = source.slice(
    source.indexOf("  const handleExtensionUiRequest = useCallback"),
    source.indexOf("  const settleUiStage = useCallback"),
  );
  const attentionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
    appShellSource.indexOf("  const handleAutoName = useCallback"),
  );

  assert.match(
    extensionRequestSource,
    /isBlockingExtensionUiRequest\(request\)[\s\S]*?onAttentionNeeded\?\.\(\{ \.\.\.request, sessionId: sessionIdRef\.current \?\? undefined \}\)/,
  );
  assert.match(chatWindowSource, /onAttentionNeeded, onSessionCreated/);
  assert.match(completionSource, /if \(!shouldShowBrowserNotification\(\)\) return/);
  assert.doesNotMatch(completionSource, /document\.visibilityState === "visible"/);
  assert.match(attentionSource, /shouldShowBrowserNotification\(\)/);
  assert.match(attentionSource, /claimExtensionAttentionNotification\(request, notifiedAttentionRequestIdsRef\.current\)/);
  assert.match(attentionSource, /tag: `pi-extension-ui:\$\{request\.id\}`/);
  assert.match(appShellSource, /onAttentionNeeded=\{handleAttentionNeeded\}/);
});

test("drops stale Todo widgets at both run lifecycle boundaries", () => {
  const clearSource = source.slice(
    source.indexOf("  const clearConversationPlanWidget = useCallback"),
    source.indexOf("  const settleUiStage = useCallback"),
  );
  const settleSource = source.slice(
    source.indexOf("  const settleUiStage = useCallback"),
    source.indexOf("  const notifyPromptStage = useCallback"),
  );
  const agentStartSource = source.slice(
    source.indexOf('case "agent_start"'),
    source.indexOf('case "agent_end"'),
  );
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );

  const agentEndSource = source.slice(
    source.indexOf('case "agent_end"'),
    source.indexOf('case "agent_settled"'),
  );

  assert.match(clearSource, /widget\.key !== "rpiv-todos"/);
  assert.match(source, /const agentLifecycleGenerationRef = useRef\(0\)/);
  assert.match(settleSource, /clearConversationPlanWidget\(\)/);
  assert.match(agentStartSource, /agentLifecycleGenerationRef\.current \+= 1[\s\S]*?clearConversationPlanWidget\(\)[\s\S]*?setAgentRunning\(true\)/);
  assert.match(sendSource, /agentLifecycleGenerationRef\.current \+= 1[\s\S]*?clearConversationPlanWidget\(\)[\s\S]*?setAgentRunning\(true\)/);
  assert.match(agentEndSource, /const finishingRunId = promptRunIdRef\.current/);
  assert.match(agentEndSource, /const finishingLifecycleGeneration = agentLifecycleGenerationRef\.current/);
  assert.match(agentEndSource, /agentLifecycleGenerationRef\.current !== finishingLifecycleGeneration/);
  assert.match(agentEndSource, /promptRunIdRef\.current !== finishingRunId/);
});

test("keeps live following cancellable when the user scrolls away from the tail", () => {
  const streamUpdateSource = source.slice(
    source.indexOf('case "message_start"'),
    source.indexOf('case "message_end"'),
  );
  const scrollHandlerSource = source.slice(
    source.indexOf("const handleScrollPositionChange"),
    source.indexOf("// Load session on mount"),
  );
  const scrollToBottomSource = source.slice(
    source.indexOf("const scrollToBottom"),
    source.indexOf("const currentModel"),
  );

  assert.match(source, /const liveFollowFrameRef = useRef<number \| null>\(null\)/);
  assert.match(source, /const previousScrollTopRef = useRef\(0\)/);
  assert.match(source, /const wasAttached = isNearBottomRef\.current;[\s\S]*?const isAttached = getLiveFollowAttached\([\s\S]*?wasAttached,[\s\S]*?previousScrollTopRef\.current,[\s\S]*?scrollTop,[\s\S]*?clientHeight,[\s\S]*?scrollHeight/);
  assert.match(scrollHandlerSource, /const isAgentRunning = agentRunningRef\.current;[\s\S]*?isAgentRunning\s*\? CHAT_SCROLL_REATTACH_TOLERANCE\s*:\s*CHAT_SCROLL_TAIL_TOLERANCE/);
  assert.match(source, /previousScrollTopRef\.current = scrollTop/);
  assert.match(scrollToBottomSource, /messagesEndRef\.current\?\.scrollIntoView\(\{ behavior \}\);\s*if \(container\) previousScrollTopRef\.current = container\.scrollTop/);
  assert.match(streamUpdateSource, /liveFollowFrameRef\.current === null/);
  assert.match(streamUpdateSource, /requestAnimationFrame\(\(\) => \{[\s\S]*?liveFollowFrameRef\.current = null;[\s\S]*?if \(isNearBottomRef\.current\) scrollToBottom\("auto"\)/);
  assert.match(scrollHandlerSource, /!wasAttached && isAttached && isAgentRunning[\s\S]*?scrollToBottom\("auto"\)/);
  assert.match(scrollHandlerSource, /cancelAnimationFrame\(liveFollowFrameRef\.current\)/);
  assert.match(source, /previousScrollTopRef\.current = container\.scrollTop;\s*container\.addEventListener\("scroll", handleScrollPositionChange/);
  assert.doesNotMatch(source, /SCROLL_BOTTOM_THRESHOLD|completionScrollAllowedRef|ignoreProgrammaticScrollUntilRef/);
});

test("keeps a newly sent user message at the top while its response starts", () => {
  const streamUpdateSource = source.slice(
    source.indexOf('case "message_start"'),
    source.indexOf('case "message_end"'),
  );
  const userScrollSource = source.slice(
    source.indexOf("const scrollUserMsgToTop"),
    source.indexOf("const handleScrollPositionChange"),
  );
  const scrollEffectSource = source.slice(
    source.indexOf("useLayoutEffect(() => {\n    if (messages.length > 0)"),
    source.indexOf("// Load model list"),
  );

  assert.match(streamUpdateSource, /!pendingScrollToUserRef\.current && isNearBottomRef\.current/);
  assert.match(source, /const \[promptAnchorActive, setPromptAnchorActive\] = useState\(false\)/);
  assert.match(source, /pendingScrollToUserRef\.current = true/);
  assert.doesNotMatch(source, /pendingScrollToUserRef\.current = true;\s*setPromptAnchorActive\(true\)/);
  assert.match(userScrollSource, /const targetTop = Math\.min\(Math\.max\(0, elAbsTop - 16\), maxScrollTop\)/);
  assert.match(userScrollSource, /cancelAnimationFrame\(liveFollowFrameRef\.current\)/);
  assert.match(userScrollSource, /isNearBottomRef\.current = true/);
  assert.match(userScrollSource, /previousScrollTopRef\.current = targetTop/);
  assert.match(userScrollSource, /container\.scrollTo\(\{ top: targetTop, behavior: "auto" \}\)/);
  assert.match(scrollEffectSource, /pendingScrollToUserRef\.current = false;[\s\S]*?scrollUserMsgToTop\(\)/);
  assert.match(chatWindowSource, /const contentEnd = spacer\.getBoundingClientRect\(\)\.top[\s\S]*?getPromptAnchorSpacerHeight\([\s\S]*?targetTop,[\s\S]*?contentEnd,[\s\S]*?container\.clientHeight/);
  assert.match(chatWindowSource, /<div ref=\{promptAnchorSpacerRef\} aria-hidden="true" \/>/);
  assert.match(chatWindowSource, /const promptAnchorAdjustmentDoneRef = useRef\(false\)/);
  assert.match(chatWindowSource, /promptAnchorAdjustmentDoneRef\.current = false/);
  assert.match(chatWindowSource, /const isInitialMeasurement = !promptAnchorAdjustmentDoneRef\.current;[\s\S]*?promptAnchorAdjustmentDoneRef\.current = true;[\s\S]*?if \(needsInitialAdjustment\) scrollUserMsgToTop\(\)/);
});

test("keeps prompt anchor measurement outside the React update cycle", () => {
  const anchorEffectStart = chatWindowSource.indexOf(
    "useLayoutEffect(() => {\n    const spacer = promptAnchorSpacerRef.current;",
  );
  assert.notEqual(anchorEffectStart, -1);
  const syncEffectStart = chatWindowSource.indexOf(
    "useLayoutEffect(() => {\n    promptAnchorUpdateRef.current?.();",
    anchorEffectStart,
  );
  assert.notEqual(syncEffectStart, -1);
  const anchorLifecycleEffectSource = chatWindowSource.slice(
    anchorEffectStart,
    syncEffectStart,
  );
  const anchorSyncEffectSource = chatWindowSource.slice(
    syncEffectStart,
    chatWindowSource.indexOf("const availableThinkingLevels"),
  );

  assert.doesNotMatch(anchorLifecycleEffectSource, /\bset[A-Z][A-Za-z0-9]*\s*\(/);
  assert.doesNotMatch(anchorSyncEffectSource, /\bset[A-Z][A-Za-z0-9]*\s*\(/);
  assert.doesNotMatch(chatWindowSource, /setPromptAnchorSpacer|useState[^\n]*promptAnchorSpacer/);
  assert.doesNotMatch(anchorLifecycleEffectSource, /streamState\.streamingMessage/);
  assert.match(anchorLifecycleEffectSource, /spacer\.style\.height = nextPromptAnchorSpacerHeight > 0/);
  assert.match(anchorLifecycleEffectSource, /promptAnchorUpdateRef\.current = updatePromptAnchorSpacer/);
  assert.match(anchorLifecycleEffectSource, /new ResizeObserver\(schedulePromptAnchorMeasure\)/);
  assert.match(anchorLifecycleEffectSource, /observer\?\.observe\(messageContent\)/);
  assert.match(anchorLifecycleEffectSource, /if \(disposed \|\| promptAnchorMeasureFrameRef\.current !== null\) return/);
  assert.match(anchorLifecycleEffectSource, /promptAnchorMeasureFrameRef\.current = requestAnimationFrame\(\(\) => \{\s*promptAnchorMeasureFrameRef\.current = null;\s*updatePromptAnchorSpacer\(\)/);
  assert.match(anchorLifecycleEffectSource, /disposed = true;[\s\S]*?promptAnchorUpdateRef\.current === updatePromptAnchorSpacer[\s\S]*?cancelAnimationFrame\(promptAnchorMeasureFrameRef\.current\)/);
  assert.match(anchorSyncEffectSource, /promptAnchorUpdateRef\.current\?\.\(\);\s*\}, \[streamState\.streamingMessage\]\)/);
  assert.match(chatWindowSource, /<div ref=\{messageContentRef\}[\s\S]*?style=\{\{/);
});

test("uses the prompt anchor as the only trailing message spacer", () => {
  assert.match(chatWindowSource, /<div ref=\{promptAnchorSpacerRef\} aria-hidden="true" \/>[\s\S]*?<div ref=\{messagesEndRef\} \/>/);
  assert.doesNotMatch(chatWindowSource, /bottomComposer(?:Ref|Height|ScrollFrameRef)/);
  assert.doesNotMatch(chatWindowSource, /new ResizeObserver\(updateBottomComposerHeight\)/);
});

test("shows a jump-to-bottom control when the viewport is detached", () => {
  assert.match(source, /const \[isNearBottom, setIsNearBottom\] = useState\(true\)/);
  assert.match(source, /isNearBottomRef\.current = isAttached;\s*setIsNearBottom\(isAttached\)/);
  assert.match(source, /isNearBottomRef\.current = true;\s*setIsNearBottom\(true\)/);
  assert.match(source, /isNearBottom,/);
  assert.match(chatWindowSource, /className="jump-to-bottom"/);
  assert.match(chatWindowSource, /sessionBusy \?[\s\S]*jump-to-bottom-dots[\s\S]*<ArrowDown/);
  assert.match(chatWindowSource, /onClick=\{\(\) => scrollToBottom\("smooth"\)\}/);
});

test("keeps a detached viewport in place when streaming completes", () => {
  const scrollEffectSource = source.slice(
    source.indexOf("useLayoutEffect(() => {\n    if (messages.length > 0)"),
    source.indexOf("// Load model list"),
  );

  assert.match(scrollEffectSource, /!agentRunningRef\.current && isNearBottomRef\.current[\s\S]*?scrollToBottom\("auto"\)/);
  assert.doesNotMatch(scrollEffectSource, /\|\|/);
  assert.match(source, /addEventListener\("scroll", handleScrollPositionChange/);
});

test("keeps compact success visible for ten seconds and lets the composer dismiss errors", () => {
  assert.match(source, /setTimeout\(\(\) => setCompactResult\(null\), 10_000\)/);
  assert.match(source, /const handleClearCompactFeedback = useCallback/);
  assert.match(source, /handleClearCompactFeedback,/);
  assert.match(chatWindowSource, /onClearCompactFeedback=\{handleClearCompactFeedback\}/);
  assert.match(chatInputSource, /onClearCompactFeedback\?: \(\) => void/);
});

test("stream integration batches text and flushes at lifecycle boundaries", () => {
  assert.match(source, /createTextDeltaBatcher\(/);
  assert.match(source, /delta\.type === "text_delta"[\s\S]*?textDeltaBatcher\.push\(delta\)/);
  assert.match(source, /textDeltaBatcher\.flush\(\);[ \t]*[\s\S]*?dispatch\(\{ type: "delta", event: delta \}\)/);
  assert.match(source, /case "message_end":[\s\S]*?textDeltaBatcher\.flush\(\)/);
  assert.match(source, /textDeltaBatcher\.dispose\(\)/);
});
