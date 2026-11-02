"use client";
import { registerAbortHandler } from "@/hooks/useKeyboardShortcuts";
import { ArrowDown, Bug, ChevronRight, Compass, ExternalLink, GitPullRequest, Sparkles, X } from "lucide-react";
import { Fragment, cloneElement, lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { AgentMessage, BashExecutionMessage, BlockingExtensionUiRequest, ExtensionUiRequest, SessionInfo, SessionTreeNode, ToolResultMessage, UserMessage } from "@/lib/types";
import { normalizeCustomPanelLines, parseAnsiLine } from "@/lib/ansi";
import { asBracketedPaste, toTerminalKeyData } from "@/lib/terminal-input";
import { extractTurnWrittenFiles } from "@/lib/turn-written-files";
import { buildChatRenderPlan, getAssistantMessageOverride, type ChatRenderPlan, type ChatRenderPlanItem, type MessagePlanItem, type ThinkingPlanItem, type ThinkingSegmentPlan } from "@/lib/chat-render-plan";
import { buildQuotedSelection } from "@/lib/quoted-selection";
import { MessageView, ThinkingBlock } from "./MessageView";
import { splitFinalAssistantBlocks } from "@/lib/message-display";
import { createMessageRefRegistry, getRefIndices, revealPlanItemCount } from "./chat-navigation";
import { ChatNavigationRefOwner } from "./ChatNavigationRefOwner";
import { isThinkingExpandedByDefault, THINKING_EXPANDED_EVENT } from "@/lib/thinking-expansion-preference";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import { ExtensionStatusBar } from "./ExtensionStatusBar";
import { ConversationPlan, getConversationPlanWidget } from "./ConversationPlan";
import { filterSubagentWidgets } from "./ExtensionWidgets";
import { GoalPanel } from "./GoalPanel";
import { DialogShell } from "./DialogShell";
import { filterGoalStatuses, filterGoalWidgets, resolveGoalPanelModel } from "@/lib/goal-panel";
import { useI18n } from "@/hooks/useI18n";
import { useAgentSession, type AgentPhase, type NoticeItem } from "@/hooks/useAgentSession";
import { useDragDrop } from "@/hooks/useDragDrop";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { SessionStatsInfo } from "@/lib/pi-types";
import type { AppUpdateResponse } from "@/lib/api-types";
import {
  captureScrollDistance,
  createSentinelPagingState,
  getMinimumVisibleRenderCount,
  growVisibleCount,
  getPromptAnchorSpacerHeight,
  getVisibleRenderWindow,
  INITIAL_VISIBLE_COUNT,
  reduceSentinelPaging,
  restoreScrollTop,
  type SentinelPagingContext,
  type SentinelPagingEvent,
} from "@/lib/chat-lazy-load";
import { SESSION_MESSAGE_WINDOW } from "@/lib/session-window";

const ChatMinimap = lazy(() => import("./ChatMinimap").then((module) => ({
  default: module.ChatMinimap,
})));

// Keyboard keys that scroll the transcript. Only real scroll intent should
// close the sentinel machine's absorbing window, so arbitrary key presses are
// ignored. Space is deliberately excluded: it belongs to the composer.
const SENTINEL_SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]);
function isSentinelScrollKey(key: string): boolean {
  return SENTINEL_SCROLL_KEYS.has(key);
}

// A scroll key typed into the composer (or any editable control) is not a
// transcript scroll.
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

interface Props {
  session: SessionInfo | null;
  sessionRunning?: boolean;
  newSessionCwd: string | null;
  newSessionDraftKey: string | null;
  onAgentEnd?: () => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo, sourceDraftKey: string) => void;
  onSessionForked?: (newSessionId: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSessionStatsChange?: (stats: SessionStatsInfo | null) => void;
  onSessionStatsPanelOpen?: () => void;
  onContextUsageChange?: (usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => void;
  onOpenFile?: (filePath: string) => void;
  onAskInNewChat?: (prompt: string, sourceSessionId: string, sourceEntryId: string) => Promise<void>;
  quoteSelectionEnabled?: boolean;
  initialPrompt?: string;
  onInitialPromptConsumed?: () => void;
  /** Completion sound state + controls, owned by AppShell so tasks finishing in
   *  a non-active workspace can still ring. */
  soundEnabled?: boolean;
  tokenSpeedEnabled?: boolean;
  playDoneSound?: () => void;
  unlockAudio?: () => void;
  /** Read-only subagent transcript mode: external composer, no child runtime. */
  subagentMode?: {
    transcriptRefreshGeneration: number;
    composer: ReactNode;
  };
}

function phaseLabel(phase: AgentPhase, t: (key: string, params?: Record<string, string | number>) => string): string | null {
  if (phase?.kind === "running_tools") {
    const latest = phase.tools[phase.tools.length - 1];
    if (latest?.progress) {
      return `${t("chat.runningNamedTool", { name: latest.name })} ${latest.progress}`;
    }
    const names = phase.tools.map((t) => t.name);
    if (names.length === 0) return t("chat.runningTool");
    if (names.length === 1) return t("chat.runningNamedTool", { name: names[0] });
    if (names.length <= 3) return t("chat.runningTools", { names: names.join(", ") });
    return t("chat.runningToolsMore", { names: names.slice(0, 2).join(", "), count: names.length - 2 });
  }
  if (phase?.kind === "waiting_model") return t("chat.waitingModel");
  if (phase?.kind === "waiting_user") return t("chat.waitingUser");
  if (phase?.kind === "running_command") return t("chat.runningCommand");
  if (phase?.kind === "stopping") return t("chat.stopping");
  return null;
}

const CHAT_MINIMAP_WIDTH = 36;
const CHAT_COLUMN_PADDING = 16;
const DESKTOP_TRANSCRIPT_WIDTH = 760;

const HOME_STARTERS = [
  { key: "chat.homeExplore" as const, prompt: "chat.homeExplorePrompt" as const, skill: "brainstorming", icon: Compass, color: "#38bdf8" },
  { key: "chat.homeBuild" as const, prompt: "chat.homeBuildPrompt" as const, skill: "ponytail", icon: Sparkles, color: "#a78bfa" },
  { key: "chat.homeReview" as const, prompt: "chat.homeReviewPrompt" as const, skill: "requesting-code-review", icon: GitPullRequest, color: "#34d399" },
  { key: "chat.homeFix" as const, prompt: "chat.homeFixPrompt" as const, skill: "systematic-debugging", icon: Bug, color: "#fb923c" },
];

function cwdBasename(cwd: string | null | undefined): string | null {
  if (!cwd) return null;
  const name = cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  return name || cwd;
}

function NewSessionUpdateLink({
  label,
}: {
  label: (version: string) => string;
}) {
  const [update, setUpdate] = useState<AppUpdateResponse | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/app-update", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return null;
        return response.json() as Promise<AppUpdateResponse>;
      })
      .then((result) => {
        if (result?.updateAvailable && result.latestVersion && result.releaseUrl) {
          setUpdate(result);
        }
      })
      .catch(() => {
        // Update checks are best-effort and must not interrupt a new session.
      });
    return () => controller.abort();
  }, []);

  if (!update) return null;
  const accessibleLabel = label(update.latestVersion);

  return (
    <a
      href={update.releaseUrl}
      target="_blank"
      rel="noopener noreferrer"
      title={accessibleLabel}
      aria-label={accessibleLabel}
      onMouseEnter={(event) => { event.currentTarget.style.background = "var(--bg-hover)"; }}
      onMouseLeave={(event) => { event.currentTarget.style.background = "transparent"; }}
      style={{
        display: "inline-flex",
        alignItems: "center",
        alignSelf: "center",
        gap: 3,
        minHeight: 32,
        minWidth: 0,
        padding: "0 4px",
        background: "transparent",
        borderRadius: 5,
        color: "var(--accent)",
        fontSize: "var(--text-ui)",
        fontWeight: 600,
        lineHeight: "var(--leading-ui)",
        textDecoration: "none",
        transition: "background 0.12s",
        whiteSpace: "nowrap",
      }}
    >
      <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>v{update.latestVersion}</span>
      <ExternalLink size={12} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />
    </a>
  );
}

function getUserInputText(message: AgentMessage): string | null {
  if (message.role !== "user") return null;
  if (typeof message.content === "string") {
    const text = message.content.trim();
    return text.length > 0 ? text : null;
  }
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text.length > 0 ? text : null;
}

function ProcessDetailsGroup({ messageCount, toolCallCount, hasError = false, partial = false, defaultExpanded = false, children, t }: { messageCount: number; toolCallCount: number; hasError?: boolean; partial?: boolean; defaultExpanded?: boolean; children: () => ReactNode; t: (key: string, params?: Record<string, string | number>) => string }) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const status = hasError ? t("chat.processErrors") : t("chat.processCompleted");
  const parts = [partial ? `${status} (${t("chat.processPartial")})` : status, `${messageCount} ${t(messageCount === 1 ? "chat.message" : "chat.messages")}`];
  if (toolCallCount > 0) parts.push(`${toolCallCount} ${t(toolCallCount === 1 ? "chat.toolCall" : "chat.toolCalls")}`);

  return (
    <div style={{ marginBottom: 10 }}>
      <button
        type="button"
        className="chat-process-summary"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          width: "auto",
          minHeight: 24,
          padding: "2px 0",
          border: "none",
          background: "transparent",
          color: "var(--text-muted)",
          cursor: "pointer",
          fontSize: "var(--text-ui)",
          textAlign: "left",
        }}
        title={expanded ? t("chat.collapseProcess") : t("chat.expandProcess")}
      >
        <ChevronRight size={12} strokeWidth={1.6} aria-hidden="true" style={{ flexShrink: 0, transform: expanded ? "rotate(90deg)" : "none", transition: "transform 0.15s" }} />
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {parts.join(" · ")}
        </span>
      </button>
      {expanded && (
        <div style={{ marginTop: 8 }}>
          {children()}
        </div>
      )}
    </div>
  );
}

function ThinkingDetailsGroup({ segments, cwd, onOpenFile }: {
  segments: ThinkingSegmentPlan[];
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(() => isThinkingExpandedByDefault());
  useEffect(() => {
    const onChange = () => setExpanded(isThinkingExpandedByDefault());
    window.addEventListener(THINKING_EXPANDED_EVENT, onChange);
    return () => window.removeEventListener(THINKING_EXPANDED_EVENT, onChange);
  }, []);

  const durationByMessage = new Map<number, number>();
  for (const segment of segments) {
    if (segment.duration !== undefined && !durationByMessage.has(segment.messageIndex)) {
      durationByMessage.set(segment.messageIndex, segment.duration);
    }
  }
  const duration = [...durationByMessage.values()].reduce((total, value) => total + value, 0);
  const countLabel = `${segments.length} ${t(segments.length === 1 ? "chat.thinkingSegment" : "chat.thinkingSegments")}`;

  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 6, overflow: "hidden", fontSize: "var(--text-ui)" }}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        title={expanded ? t("chat.collapseThinking") : t("chat.expandThinking")}
        style={{
          display: "flex", alignItems: "center", gap: 6, width: "100%", padding: "6px 10px",
          background: "var(--bg-panel)", border: "none", color: "var(--text-muted)", cursor: "pointer",
          fontSize: "var(--text-ui)", textAlign: "left",
        }}
      >
        <ChevronRight size={12} strokeWidth={1.6} aria-hidden="true" style={{ flexShrink: 0, transform: expanded ? "rotate(90deg)" : "none", transition: "transform 0.15s" }} />
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t("i18n.thinking")} · {countLabel}</span>
        {duration > 0 ? (
          <span style={{ marginLeft: "auto", fontSize: "var(--text-meta)", color: "var(--text-dim)", fontVariantNumeric: "tabular-nums" }}>{duration}s</span>
        ) : null}
      </button>
      {expanded ? (
        <div style={{ borderTop: "1px solid var(--border)", background: "var(--bg-panel)" }}>
          {segments.map((segment, index) => (
            <div key={`${segment.entryId ?? segment.messageIndex}-${segment.blockIndex}`} style={{ padding: "8px 10px", borderTop: index === 0 ? "none" : "1px solid var(--border)" }}>
              <ThinkingBlock
                block={segment.block}
                blockIndex={segment.blockIndex}
                entryId={segment.entryId}
                sessionId={segment.sessionId}
                isStreaming={false}
                cwd={cwd}
                onOpenFile={onOpenFile}
                embedded
                forceExpanded
              />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function useMessageRefs(count: number): RefObject<(HTMLDivElement | null)[]> {
  const refs = useRef<(HTMLDivElement | null)[]>([]);
  if (refs.current.length < count) {
    refs.current.push(...Array<null>(count - refs.current.length).fill(null));
  } else if (refs.current.length > count) {
    refs.current.length = count;
  }
  return refs;
}

type HistoryTranscriptProps = {
  messages: AgentMessage[];
  entryIds: string[];
  plan: ChatRenderPlan;
  visibleCount: number;
  historyHasMore: boolean;
  loadingOlderHistory: boolean;
  messageRefs: RefObject<(HTMLDivElement | null)[]>;
  lastUserMsgRef: RefObject<HTMLDivElement | null>;
  sentinelRef: (node: HTMLButtonElement | null) => void;
  onSentinelEvent: (event: SentinelPagingEvent) => void;
  toolResultsMap: Map<string, ToolResultMessage>;
  modelNames: Record<string, string>;
  messageCwd?: string;
  onOpenFile?: (filePath: string) => void;
  sessionId?: string;
  isSubagentMode: boolean;
  sessionBusy: boolean;
  isNew: boolean;
  handleFork: (entryId: string) => void | Promise<void>;
  handleNavigate: (entryId: string) => void | Promise<void>;
  handleEditContent: (message: UserMessage) => void;
  forkingEntryId: string | null;
  tokenSpeedEnabled: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
};

export const HistoryTranscript = memo(function HistoryTranscript({
  messages,
  entryIds,
  plan,
  visibleCount,
  historyHasMore,
  loadingOlderHistory,
  messageRefs,
  lastUserMsgRef,
  sentinelRef,
  onSentinelEvent,
  toolResultsMap,
  modelNames,
  messageCwd,
  onOpenFile,
  sessionId,
  isSubagentMode,
  sessionBusy,
  isNew,
  handleFork,
  handleNavigate,
  handleEditContent,
  forkingEntryId,
  tokenSpeedEnabled,
  t,
}: HistoryTranscriptProps) {
  const registry = useMemo(() => createMessageRefRegistry(messageRefs, lastUserMsgRef), [messageRefs, lastUserMsgRef]);
  const sourceOrdinals = useMemo(() => {
    let ordinal = 0;
    return messages.map((message) => message.role === "user" || message.role === "assistant" ? ordinal++ : undefined);
  }, [messages]);
  // Resolve answer membership once per source. A long entry may produce hundreds
  // of visible fragments, so repeating final splitting/indexOf per fragment
  // would turn otherwise linear rendering preparation into quadratic work.
  const sourceAnswers = useMemo(() => messages.map((source) => {
    if (source.role !== "assistant") return null;
    const blocks = new Set(splitFinalAssistantBlocks(source).answerBlocks);
    const indices = new Set<number>();
    source.content.forEach((block, index) => { if (blocks.has(block)) indices.add(index); });
    return { blocks, indices };
  }), [messages]);

  const renderMessage = (item: MessagePlanItem, inProcess = false): ReactNode => {
    const sourceMessage = messages[item.sourceIndex]!;
    const blockIndices = item.assistantBlockIndices;
    const message = sourceMessage.role === "assistant"
      ? getAssistantMessageOverride(sourceMessage, item.assistantBlocks, item.omitUsage, item.omitStatus, blockIndices)
      : sourceMessage;
    const previousAssistantEntryId = message.role === "user"
      && item.sourceIndex > 0
      && messages[item.sourceIndex - 1]?.role === "assistant"
      ? entryIds[item.sourceIndex - 1]
      : undefined;
    // A fragment without a ref still needs an entry + block identity. Core
    // supplies matching final/visible prefixes; this fallback also handles old plans.
    const blockIndex = blockIndices?.[0]
      ?? (sourceMessage.role === "assistant" && item.assistantBlocks?.[0] ? sourceMessage.content.indexOf(item.assistantBlocks[0]) : undefined);
    const keyPrefix = item.keyPrefix ?? (blockIndex === undefined ? "message" : `message-${blockIndex}`);
    const sourceOrdinal = sourceOrdinals[item.sourceIndex];
    const answer = sourceAnswers[item.sourceIndex];
    const containsAnswer = sourceMessage.role === "assistant" && answer !== null
      && (blockIndices
        ? blockIndices.some((index) => answer.indices.has(index))
        : (item.assistantBlocks ?? sourceMessage.content).some((block) => answer.blocks.has(block)));
    const writtenFiles = item.turnContent
      ? extractTurnWrittenFiles(item.turnContent, toolResultsMap, messageCwd)
      : undefined;
    const view = (
      <MessageView
        key={`${keyPrefix}-view-${item.entryKey}`}
        message={message}
        toolResults={toolResultsMap}
        modelNames={modelNames}
        cwd={messageCwd}
        onOpenFile={onOpenFile}
        entryId={entryIds[item.sourceIndex]}
        onFork={isSubagentMode || sessionBusy || isNew || (item.sourceIndex === 0 && message.role === "user") ? undefined : handleFork}
        forking={forkingEntryId === entryIds[item.sourceIndex]}
        onNavigate={isSubagentMode || sessionBusy ? undefined : handleNavigate}
        prevAssistantEntryId={sessionBusy ? undefined : previousAssistantEntryId}
        onEditContent={!isSubagentMode ? handleEditContent : undefined}
        showTimestamp={item.showTimestamp}
        prevTimestamp={item.sourceIndex > 0 ? (messages[item.sourceIndex - 1] as AgentMessage & { timestamp?: number }).timestamp : undefined}
        sessionId={sessionId}
        writtenFiles={writtenFiles}
        tokenSpeedEnabled={tokenSpeedEnabled}
      />
    );
    return (
      <ChatNavigationRefOwner
        key={`${keyPrefix}-${item.entryKey}`}
        registry={registry}
        indices={inProcess ? [] : getRefIndices(item)}
        isLastUser={!inProcess && item.sourceIndex === plan.lastUserMessageIndex}
        answerOrdinal={containsAnswer && sourceOrdinal !== undefined ? sourceOrdinal : undefined}
      >
        {view}
      </ChatNavigationRefOwner>
    );
  };

  const renderThinking = (item: ThinkingPlanItem, inProcess = false): ReactNode => {
    const thinkingView = item.segments.length === 1 ? (
      <div key={`thinking-${item.key}`} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <ThinkingBlock block={item.segments[0]!.block} blockIndex={item.segments[0]!.blockIndex} entryId={item.segments[0]!.entryId} sessionId={item.segments[0]!.sessionId} duration={item.segments[0]!.duration} cwd={messageCwd} onOpenFile={onOpenFile} />
      </div>
    ) : (
      <div key={`thinking-group-${item.key}`}>
        <ThinkingDetailsGroup segments={item.segments} cwd={messageCwd} onOpenFile={onOpenFile} />
      </div>
    );
    if (inProcess) return thinkingView;
    return (
      <ChatNavigationRefOwner key={`thinking-standalone-${item.key}`} registry={registry} indices={getRefIndices(item)} marginBottom={16}>
        {thinkingView}
      </ChatNavigationRefOwner>
    );
  };

  const renderItem = (item: ChatRenderPlanItem, inProcess = false): ReactNode => {
    if (item.kind === "message") return renderMessage(item, inProcess);
    if (item.kind === "thinking") return renderThinking(item, inProcess);
    return (
      <ChatNavigationRefOwner
        key={`process-group-${item.key}`}
        registry={registry}
        indices={getRefIndices(item)}
      >
        <ProcessDetailsGroup messageCount={item.messageCount} toolCallCount={item.toolCallCount} hasError={item.hasError} partial={item.partial} t={t}>
          {() => item.children.map((child) => renderItem(child, true))}
        </ProcessDetailsGroup>
      </ChatNavigationRefOwner>
    );
  };

  const { startIndex, hasMore } = getVisibleRenderWindow(plan.items.length, visibleCount);
  // Slice the visible descriptor window first so invisible plan entries never
  // reach renderItem (and therefore never allocate transcript JSX).
  const visibleItems = plan.items.slice(startIndex);
  const rendered = visibleItems.map((item) => renderItem(item));
  const showSentinel = hasMore || historyHasMore;
  return (
    <>
      {showSentinel && (
        <button
          ref={sentinelRef}
          type="button"
          className="block w-full py-3 text-center text-xs text-text-muted hover:text-text disabled:cursor-wait disabled:opacity-60"
          disabled={loadingOlderHistory && !hasMore}
          aria-busy={loadingOlderHistory && !hasMore}
          onClick={() => onSentinelEvent({ type: "click", planHasMore: hasMore })}
        >
          {t("chat.loadEarlier", { count: hasMore ? startIndex : SESSION_MESSAGE_WINDOW })}
        </button>
      )}
      {rendered}
    </>
  );

});

export function ChatWindow({ session, sessionRunning, newSessionCwd, newSessionDraftKey, onAgentEnd, onAttentionNeeded, onSessionCreated, onSessionForked, modelsRefreshKey, chatInputRef, onBranchDataChange, onSystemPromptChange, onSessionStatsChange, onSessionStatsPanelOpen, onContextUsageChange, onOpenFile, onAskInNewChat, quoteSelectionEnabled = false, initialPrompt, onInitialPromptConsumed, playDoneSound = () => {}, unlockAudio, subagentMode, tokenSpeedEnabled = true }: Props) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const playDoneSoundRef = useRef(playDoneSound);
  playDoneSoundRef.current = playDoneSound;
  const soundedExtensionDialogIdRef = useRef<string | null>(null);

  // 稳定化 onEditContent 引用，配合 React.memo 防止历史消息重渲染
  const handleEditContent = useCallback((message: UserMessage) => {
    chatInputRef?.current?.replaceMessage(message);
  }, [chatInputRef]);

  const {
    data, loading, error, messages, entryIds, historyHasMore, loadingOlderHistory, streamState,
    agentRunning, bashRunning, pendingBash, modelNames, modelList, modelError, modelScopeWarnings, modelThinkingLevels, modelThinkingLevelMaps, toolPreset, thinkingLevel,
    retryInfo, contextUsage, forkingEntryId,
    isCompacting, compactError, compactResult, displayModel: displayModelValue, modelSwitching, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages, activeToolResults,
    notices, dismissNotice, extensionDialog, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput, runExtensionCommand,
    isAutoModelSelection,
    agentPhase,
    isNew,
    isNearBottom,
    sessionIdRef, messagesEndRef, scrollContainerRef,
    lastUserMsgRef, promptAnchorActive,
    handleSend, handleAbort, handleFork, handleNavigate, handleModelChange,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    handleClearCompactFeedback,
    handleQueueRemoveItem, handleQueueEditItem, handleQueueSteerItem, handleSteerAllQueued,
    handleBuiltinSlashCommand,
    handleToolPresetChange, handleThinkingLevelChange, loadSlashCommands, loadOlderHistory, scrollToBottom, scrollUserMsgToTop,
  } = useAgentSession({
    session, sessionRunning, newSessionCwd, newSessionDraftKey, onAgentEnd, onAttentionNeeded, onSessionCreated, onSessionForked,
    modelsRefreshKey, chatInputRef, onBranchDataChange, onSystemPromptChange, onSessionStatsPanelOpen,
    readOnlyHistory: Boolean(subagentMode),
    historyRefreshGeneration: subagentMode?.transcriptRefreshGeneration,
  });
  const sessionBusy = agentRunning || bashRunning;
  const [quotedSelection, setQuotedSelection] = useState<{
    text: string;
    top: number;
    left: number;
    sourceEntryId?: string;
  } | null>(null);
  const [quoteInputOpen, setQuoteInputOpen] = useState(false);
  const [quoteSubmitting, setQuoteSubmitting] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const quotePopoverRef = useRef<HTMLDivElement | null>(null);
  const quoteChatInputRef = useRef<ChatInputHandle | null>(null);
  const closeQuotedSelection = useCallback(() => {
    setQuotedSelection(null);
    setQuoteInputOpen(false);
    setQuoteError(null);
  }, []);

  useEffect(() => {
    if (!quoteSelectionEnabled) closeQuotedSelection();
  }, [quoteSelectionEnabled, closeQuotedSelection]);
  const goalModel = resolveGoalPanelModel({
    widgets: extensionWidgets,
    statuses: extensionStatuses,
    sessionGoal: data?.context.goal ?? null,
    live: Boolean(sessionRunning || agentRunning),
  });
  const visibleStatuses = filterGoalStatuses(extensionStatuses);
  const visibleWidgets = filterGoalWidgets(extensionWidgets);
  const conversationPlanWidget = getConversationPlanWidget(visibleWidgets);
  const planCacheRef = useRef<{ sessionId: string | null; widget: typeof conversationPlanWidget }>({
    sessionId: null,
    widget: undefined,
  });
  const sessionKey = session?.id ?? null;
  const prevAgentRunningRef = useRef(agentRunning);
  if (planCacheRef.current.sessionId !== sessionKey) {
    planCacheRef.current = { sessionId: sessionKey, widget: conversationPlanWidget };
  } else if (conversationPlanWidget) {
    planCacheRef.current.widget = conversationPlanWidget;
  } else if (agentRunning && !prevAgentRunningRef.current) {
    // Next turn: drop cached rows so completed tasks from the last turn stay gone.
    planCacheRef.current.widget = undefined;
  }
  prevAgentRunningRef.current = agentRunning;
  const activeConversationPlanWidget = conversationPlanWidget ?? planCacheRef.current.widget;
  const planFooterWidgets = conversationPlanWidget
    ? visibleWidgets.filter((widget) => widget !== conversationPlanWidget)
    : visibleWidgets;
  const footerWidgets = filterSubagentWidgets(planFooterWidgets);

  useEffect(() => {
    if (!extensionDialog || soundedExtensionDialogIdRef.current === extensionDialog.id) return;
    soundedExtensionDialogIdRef.current = extensionDialog.id;
    playDoneSoundRef.current();
  }, [extensionDialog]);

  // Register the abort handler for the global Esc shortcut
  useEffect(() => {
    registerAbortHandler(sessionBusy ? handleAbort : null);
  }, [sessionBusy, handleAbort]);

  // --- Lazy-load historical messages ---
  // Only render the last N messages initially. When the user scrolls to the
  // top, load another page while keeping the scroll position stable.
  const [requestedVisibleCount, setRequestedVisibleCount] = useState(INITIAL_VISIBLE_COUNT);
  const [sentinelElement, setSentinelElement] = useState<HTMLButtonElement | null>(null);
  const prevScrollDistanceRef = useRef<number | null>(null);
  const sentinelStateRef = useRef(createSentinelPagingState());

  const hasStreamingContent = Boolean(streamState.streamingMessage?.content.length);
  const transcriptSessionId = session?.id ?? sessionIdRef.current ?? undefined;
  const plan = useMemo(() => buildChatRenderPlan({
    messages,
    entryIds,
    isStreaming: streamState.isStreaming,
    historyHasMore,
    headAnchored: data?.headAnchored,
    sessionId: transcriptSessionId,
  }), [data?.headAnchored, entryIds, historyHasMore, messages, streamState.isStreaming, transcriptSessionId]);
  // A long tool/process turn appends many plan descriptors after the last user
  // message. Keep the window at least large enough to render that message so
  // `lastUserMsgRef` (and the prompt anchor) never points at an unmounted node.
  const minimumVisibleCount = useMemo(
    () => getMinimumVisibleRenderCount(plan, INITIAL_VISIBLE_COUNT),
    [plan],
  );
  const visibleCount = Math.max(requestedVisibleCount, minimumVisibleCount);
  const visibleCountRef = useRef(visibleCount);
  visibleCountRef.current = visibleCount;

  // Live paging context for the sentinel state machine. The IntersectionObserver
  // outlives individual renders, so it reads the current flags from this ref.
  const sentinelContextRef = useRef<SentinelPagingContext>({
    renderedHasMore: false,
    historyHasMore: false,
    loadingOlderHistory: false,
  });
  sentinelContextRef.current = {
    renderedHasMore: getVisibleRenderWindow(plan.items.length, visibleCount).hasMore,
    historyHasMore,
    loadingOlderHistory,
  };

  // Single entry point for every sentinel trigger (click, observer, user
  // scroll). The state machine owns the cascade timing; this function only
  // performs the action it returns.
  const runSentinelEvent = useCallback((event: SentinelPagingEvent) => {
    const { action, state } = reduceSentinelPaging(
      sentinelStateRef.current,
      event,
      sentinelContextRef.current,
    );
    sentinelStateRef.current = state;
    if (action === "none") return;
    const container = scrollContainerRef.current;
    if (container) {
      prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
    }
    if (action === "expand") {
      setRequestedVisibleCount((prev) => growVisibleCount(prev, visibleCountRef.current));
      return;
    }
    void loadOlderHistory().then((added) => {
      if (added > 0) {
        setRequestedVisibleCount((prev) => growVisibleCount(prev, visibleCountRef.current, added));
      } else {
        // No rows arrived: drop the pre-capture so a later unrelated window
        // change cannot restore to a stale scroll distance.
        prevScrollDistanceRef.current = null;
      }
    });
  }, [loadOlderHistory, scrollContainerRef, setRequestedVisibleCount]);

  useEffect(() => {
    setRequestedVisibleCount(INITIAL_VISIBLE_COUNT);
    // A fresh session starts with an idle, unarmed sentinel: a visible sentinel
    // on the first screen must not trigger an immediate local + API cascade.
    sentinelStateRef.current = createSentinelPagingState();
  }, [sessionKey]);

  // IntersectionObserver on the sentinel button at the top of the list, plus
  // the real user-input signals that close the machine's absorbing window.
  //
  // The observer is deliberately connected to the sentinel element itself and
  // not re-created when `visibleCount`/`messages.length` change: a re-created
  // observer fires a synthetic initial callback that used to re-arm the
  // sentinel and cascade a local expand into an API page. The state machine
  // absorbs any residual self-inflicted notification until a real user scroll
  // cycle (intent + position change) completes.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!sentinelElement || !container) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        runSentinelEvent({ type: "observer", intersecting: entry.isIntersecting });
      },
      { root: container, threshold: 0 },
    );
    observer.observe(sentinelElement);

    // Intent comes from gestures that actually scroll the transcript. A
    // transcript click is a pointerdown whose target is a child, so it is not
    // treated as scroll intent (a scrollbar drag targets the container).
    const handleScrollIntent = () => runSentinelEvent({ type: "user-scroll-intent" });
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target === container) runSentinelEvent({ type: "user-scroll-intent" });
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isSentinelScrollKey(event.key) && !isEditableTarget(event.target)) {
        runSentinelEvent({ type: "user-scroll-intent" });
      }
    };
    // The position transition. Programmatic restores fire this too, but the
    // machine ignores them because no intent was recorded.
    const handleScroll = () => runSentinelEvent({ type: "user-scroll" });
    container.addEventListener("wheel", handleScrollIntent, { passive: true });
    container.addEventListener("touchmove", handleScrollIntent, { passive: true });
    container.addEventListener("pointerdown", handlePointerDown, { passive: true });
    container.addEventListener("scroll", handleScroll, { passive: true });
    window.addEventListener("keydown", handleKeyDown);

    return () => {
      observer.disconnect();
      container.removeEventListener("wheel", handleScrollIntent);
      container.removeEventListener("touchmove", handleScrollIntent);
      container.removeEventListener("pointerdown", handlePointerDown);
      container.removeEventListener("scroll", handleScroll);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [sentinelElement, runSentinelEvent, scrollContainerRef]);

  // After visibleCount increases (older messages prepended), restore the
  // scroll position in the same commit, before the browser paints, so the
  // prepended history can never shift the viewport (no CLS). This must stay
  // synchronous: a passive effect or requestAnimationFrame would let one
  // frame paint at the top of the newly grown transcript.
  useLayoutEffect(() => {
    if (prevScrollDistanceRef.current == null) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollTop = restoreScrollTop(container.scrollHeight, prevScrollDistanceRef.current);
    prevScrollDistanceRef.current = null;
  }, [visibleCount, scrollContainerRef]);
  // Push session stats up to AppShell for the top bar.
  // Compare scalar fields to avoid loops from new object identity each render.
  const statsKey = sessionStats
    ? [
      sessionStats.sessionId,
      sessionStats.sessionFile ?? "",
      sessionStats.sessionName ?? "",
      sessionStats.userMessages,
      sessionStats.assistantMessages,
      sessionStats.toolCalls,
      sessionStats.toolResults,
      sessionStats.totalMessages,
      sessionStats.tokens.input,
      sessionStats.tokens.output,
      sessionStats.tokens.cacheRead,
      sessionStats.tokens.cacheWrite,
      sessionStats.tokens.total,
      sessionStats.cost ?? 0,
      sessionStats.totalActiveMs ?? 0,
    ].join("|")
    : null;
  const sessionStatsRef = useRef(sessionStats);
  sessionStatsRef.current = sessionStats;
  useEffect(() => {
    onSessionStatsChange?.(sessionStatsRef.current);
  }, [statsKey, onSessionStatsChange]);
  useEffect(() => () => { onSessionStatsChange?.(null); }, [onSessionStatsChange]);

  // Push context usage up to AppShell as well.
  const ctxKey = contextUsage
    ? `${contextUsage.percent ?? "null"}|${contextUsage.contextWindow}|${contextUsage.tokens ?? "null"}`
    : null;
  const contextUsageRef = useRef(contextUsage);
  contextUsageRef.current = contextUsage;
  useEffect(() => {
    onContextUsageChange?.(contextUsageRef.current);
  }, [ctxKey, onContextUsageChange]);
  useEffect(() => () => { onContextUsageChange?.(null); }, [onContextUsageChange]);

  const onDrop = useCallback((files: File[]) => {
    chatInputRef?.current?.addImages(files);
  }, [chatInputRef]);

  const { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);

  const visibleMessageCount = useMemo(
    () => messages.reduce((count, message) => count + Number(message.role === "user" || message.role === "assistant"), 0),
    [messages],
  );
  // Stable Map identity: `messages` doesn't change during streaming updates
  // (the streaming message lives in streamState), so memoized MessageViews
  // skip re-rendering on every message_update event. An inline `new Map()`
  // here used to defeat MessageView's memo() on each streamed chunk.
  const toolResultsMap = useMemo(() => {
    const map = new Map<string, ToolResultMessage>();
    messages.forEach((msg, index) => {
      if (msg.role === "toolResult") {
        map.set((msg as ToolResultMessage).toolCallId, { ...(msg as ToolResultMessage), entryId: entryIds[index] });
      }
    });
    for (const result of activeToolResults) {
      if (!map.has(result.toolCallId)) map.set(result.toolCallId, result);
    }
    return map;
  }, [activeToolResults, entryIds, messages]);
  const inputHistory = useMemo(() => {
    const seen = new Set<string>();
    const history: string[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const text = getUserInputText(messages[i]);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      history.push(text);
      if (history.length >= 50) break;
    }
    return history.reverse();
  }, [messages]);
  const messageRefs = useMessageRefs(visibleMessageCount);
  const revealHistoryForMinimap = useCallback(() => {
    const container = scrollContainerRef.current;
    if (container && plan.items.length > visibleCountRef.current) {
      prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
    }
    setRequestedVisibleCount((current) => revealPlanItemCount(current, plan.items.length));
  }, [plan.items.length, scrollContainerRef]);

  const isEmptyNew = isNew && messages.length === 0 && !streamState.isStreaming && !sessionBusy;
  const homeCwdLabel = cwdBasename(newSessionCwd ?? session?.cwd);
  const messageCwd = session?.cwd ?? newSessionCwd ?? undefined;
  const messageContentRef = useRef<HTMLDivElement | null>(null);
  const captureQuotedSelection = useCallback(() => {
    if (!quoteSelectionEnabled || quoteInputOpen) return;
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const root = messageContentRef.current;
    if (!selection || selection.isCollapsed || !range || !root || !root.contains(range.commonAncestorContainer)) {
      setQuotedSelection(null);
      return;
    }
    const text = selection.toString().trim();
    if (!text) {
      setQuotedSelection(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const ancestor = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? range.commonAncestorContainer as Element
      : range.commonAncestorContainer.parentElement;
    const start = range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer as Element
      : range.startContainer.parentElement;
    const end = range.endContainer.nodeType === Node.ELEMENT_NODE
      ? range.endContainer as Element
      : range.endContainer.parentElement;
    const sourceEntryId = [ancestor, start, end]
      .map((element) => element?.closest<HTMLElement>("[data-message-role=\"assistant\"]")?.dataset.entryId)
      .find((entryId): entryId is string => Boolean(entryId));
    setQuotedSelection({
      text,
      top: Math.min(window.innerHeight - 44, rect.bottom + 8),
      left: Math.max(64, Math.min(window.innerWidth - 64, rect.left + rect.width / 2)),
      sourceEntryId,
    });
  }, [quoteSelectionEnabled, quoteInputOpen]);

  useEffect(() => {
    if (!quoteInputOpen || !quotedSelection) return;
    quoteChatInputRef.current?.insertIfEmpty(buildQuotedSelection(
      quotedSelection.text,
      t("chat.quoteIntro"),
      t("chat.quoteQuestion"),
    ));
  }, [quoteInputOpen, quotedSelection, t]);

  useLayoutEffect(() => {
    const popover = quotePopoverRef.current;
    if (!popover || !quotedSelection) return;
    const viewport = window.visualViewport;
    const position = () => {
      const rect = popover.getBoundingClientRect();
      const top = viewport?.offsetTop ?? 0;
      const left = viewport?.offsetLeft ?? 0;
      popover.style.top = `${Math.max(top + 8, Math.min(quotedSelection.top, top + (viewport?.height ?? window.innerHeight) - rect.height - 8))}px`;
      popover.style.left = `${Math.max(left + 8, Math.min(quotedSelection.left - rect.width / 2, left + (viewport?.width ?? window.innerWidth) - rect.width - 8))}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(popover);
    window.addEventListener("resize", position);
    viewport?.addEventListener("resize", position);
    viewport?.addEventListener("scroll", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      viewport?.removeEventListener("resize", position);
      viewport?.removeEventListener("scroll", position);
    };
  }, [quotedSelection, quoteInputOpen, quoteError]);

  useEffect(() => {
    if (!quotedSelection) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!quoteInputOpen && !quotePopoverRef.current?.contains(event.target as Node)) closeQuotedSelection();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (!quoteSubmitting) closeQuotedSelection();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [quotedSelection, quoteInputOpen, quoteSubmitting, closeQuotedSelection]);

  const askSelectionHere = useCallback(() => {
    if (!quotedSelection) return;
    chatInputRef?.current?.insertText(buildQuotedSelection(
      quotedSelection.text,
      t("chat.quoteIntro"),
      t("chat.quoteQuestion"),
    ));
    window.getSelection()?.removeAllRanges();
    closeQuotedSelection();
  }, [chatInputRef, quotedSelection, closeQuotedSelection, t]);

  const askSelectionInNewChat = useCallback(async (prompt: string) => {
    const sourceSessionId = sessionIdRef.current ?? session?.id;
    if (quoteSubmitting || !prompt.trim() || !quotedSelection?.sourceEntryId || !sourceSessionId || !onAskInNewChat) return;
    setQuoteSubmitting(true);
    setQuoteError(null);
    unlockAudio?.();
    try {
      await onAskInNewChat(
        prompt,
        sourceSessionId,
        quotedSelection.sourceEntryId,
      );
      closeQuotedSelection();
    } catch (error) {
      quoteChatInputRef.current?.restoreSubmission(prompt);
      setQuoteError(error instanceof Error ? error.message : String(error));
    } finally {
      setQuoteSubmitting(false);
    }
  }, [onAskInNewChat, quotedSelection, quoteSubmitting, session?.id, closeQuotedSelection, unlockAudio]);

  const initialPromptSentRef = useRef(false);
  useEffect(() => {
    if (loading || error || !initialPrompt || initialPromptSentRef.current) return;
    initialPromptSentRef.current = true;
    onInitialPromptConsumed?.();
    void handleSend(initialPrompt);
  }, [initialPrompt, loading, error, handleSend, onInitialPromptConsumed]);
  const promptAnchorSpacerRef = useRef<HTMLDivElement | null>(null);
  const promptAnchorSpacerHeightRef = useRef(0);
  const promptAnchorMeasureFrameRef = useRef<number | null>(null);
  const promptAnchorAdjustmentDoneRef = useRef(false);
  const promptAnchorUpdateRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const spacer = promptAnchorSpacerRef.current;
    if (!agentRunning || !promptAnchorActive) {
      promptAnchorUpdateRef.current = null;
      promptAnchorSpacerHeightRef.current = 0;
      promptAnchorAdjustmentDoneRef.current = false;
      if (spacer) spacer.style.height = "";
      return;
    }

    const container = scrollContainerRef.current;
    const messageContent = messageContentRef.current;
    const userMessage = lastUserMsgRef.current;
    if (!container || !messageContent || !userMessage || !spacer) return;

    let disposed = false;
    const updatePromptAnchorSpacer = () => {
      if (
        disposed
        || scrollContainerRef.current !== container
        || messageContentRef.current !== messageContent
        || lastUserMsgRef.current !== userMessage
        || promptAnchorSpacerRef.current !== spacer
      ) return;

      const containerTop = container.getBoundingClientRect().top;
      const userMessageTop = userMessage.getBoundingClientRect().top
        - containerTop
        + container.scrollTop;
      const targetTop = Math.max(0, userMessageTop - 16);
      const contentEnd = spacer.getBoundingClientRect().top
        - containerTop
        + container.scrollTop;
      const nextPromptAnchorSpacerHeight = getPromptAnchorSpacerHeight(
        targetTop,
        contentEnd,
        container.clientHeight,
      );

      const isInitialMeasurement = !promptAnchorAdjustmentDoneRef.current;
      const needsInitialAdjustment = isInitialMeasurement
        && nextPromptAnchorSpacerHeight > 0;
      if (isInitialMeasurement) promptAnchorAdjustmentDoneRef.current = true;
      if (nextPromptAnchorSpacerHeight === promptAnchorSpacerHeightRef.current) return;

      promptAnchorSpacerHeightRef.current = nextPromptAnchorSpacerHeight;
      spacer.style.height = nextPromptAnchorSpacerHeight > 0
        ? `${nextPromptAnchorSpacerHeight}px`
        : "";
      if (needsInitialAdjustment) scrollUserMsgToTop();
    };

    promptAnchorUpdateRef.current = updatePromptAnchorSpacer;
    const schedulePromptAnchorMeasure = () => {
      if (disposed || promptAnchorMeasureFrameRef.current !== null) return;
      promptAnchorMeasureFrameRef.current = requestAnimationFrame(() => {
        promptAnchorMeasureFrameRef.current = null;
        updatePromptAnchorSpacer();
      });
    };

    updatePromptAnchorSpacer();
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(schedulePromptAnchorMeasure);
    observer?.observe(container);
    observer?.observe(messageContent);
    observer?.observe(userMessage);
    return () => {
      disposed = true;
      if (promptAnchorUpdateRef.current === updatePromptAnchorSpacer) {
        promptAnchorUpdateRef.current = null;
      }
      observer?.disconnect();
      if (promptAnchorMeasureFrameRef.current !== null) {
        cancelAnimationFrame(promptAnchorMeasureFrameRef.current);
        promptAnchorMeasureFrameRef.current = null;
      }
    };
  }, [
    agentRunning,
    lastUserMsgRef,
    messages.length,
    promptAnchorActive,
    scrollContainerRef,
    scrollUserMsgToTop,
  ]);

  useLayoutEffect(() => {
    promptAnchorUpdateRef.current?.();
  }, [streamState.streamingMessage]);

  const availableThinkingLevels = displayModelValue
    ? (modelThinkingLevels[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  const currentThinkingLevelMap = displayModelValue
    ? (modelThinkingLevelMaps[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  const chatInputElement = (
    <ChatInput
      ref={chatInputRef}
      onSend={handleSend}
      onAbort={handleAbort}
      onSteer={agentRunning ? handleSteer : undefined}
      onFollowUp={agentRunning ? handleFollowUp : undefined}
      onPromptWithStreamingBehavior={agentRunning ? handlePromptWithStreamingBehavior : undefined}
      onSteerAllQueued={session ? handleSteerAllQueued : undefined}
      onQueueRemoveItem={session ? handleQueueRemoveItem : undefined}
      onQueueEditItem={session ? handleQueueEditItem : undefined}
      onQueueSteerItem={session ? handleQueueSteerItem : undefined}
      isStreaming={sessionBusy}
      model={displayModelValue}
      isAutoModelSelection={isAutoModelSelection}
      modelNames={modelNames}
      modelList={modelList}
      modelError={modelError}
      modelScopeWarnings={modelScopeWarnings}
      onModelChange={handleModelChange}
      modelSwitching={modelSwitching}
      onCompact={session || isNew ? handleCompact : undefined}
      onAbortCompaction={handleAbortCompaction}
      onClearCompactFeedback={handleClearCompactFeedback}
      isCompacting={isCompacting}
      compactError={compactError}
      compactResult={compactResult}
      toolPreset={toolPreset}
      onToolPresetChange={session || isNew ? handleToolPresetChange : undefined}
      thinkingLevel={thinkingLevel}
      onThinkingLevelChange={session || isNew ? handleThinkingLevelChange : undefined}
      availableThinkingLevels={availableThinkingLevels}
      thinkingLevelMap={currentThinkingLevelMap}
      retryInfo={retryInfo}
      queuedMessages={queuedMessages}
      inputHistory={inputHistory}
      slashCommands={slashCommands}
      slashCommandsLoading={slashCommandsLoading}
      onLoadSlashCommands={loadSlashCommands}
      onBuiltinCommand={handleBuiltinSlashCommand}
      onAudioUnlock={unlockAudio}
      draftKey={session?.id ?? newSessionDraftKey ?? undefined}
      cwd={session?.cwd ?? newSessionCwd}
      workspaceHint={isEmptyNew ? homeCwdLabel : null}
    />
  );

  if (loading && messages.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-text-muted">
        {t("chat.loadingSession")}
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex h-full items-center justify-center text-red-400">
        {error}
      </div>
    );
  }

  return (
    <div
      className="relative flex h-full min-w-0 flex-col overflow-hidden"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      aria-busy={loading}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {loading && (
        <div className="absolute inset-0 z-40 flex items-center justify-center bg-white/55 text-text-muted backdrop-blur-[1px] dark:bg-black/45">
          <span className="rounded-full bg-white/90 px-4 py-2 text-sm shadow-sm dark:bg-neutral-900/90">
            {t("chat.loadingSession")}
          </span>
        </div>
      )}

      {isDragOver && (
        <div className="pointer-events-none absolute inset-0 z-50 flex animate-[drop-zone-in_0.15s_ease_both] items-center justify-center bg-[rgba(37,99,235,0.06)] backdrop-blur-[1px]">
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {[0, 0.8, 1.6].map((delay) => (
              <div
                key={delay}
                className="absolute h-[720px] w-[720px] rounded-full border-[1.5px] border-solid border-[rgba(37,99,235,0.5)] animate-[drop-ripple_2.4s_ease-out_infinite_backwards]"
                style={{ transformOrigin: "center", animationDelay: `${delay}s` }}
              />
            ))}
          </div>
          <svg
            width="280" height="280" viewBox="0 0 140 140" fill="none" xmlns="http://www.w3.org/2000/svg"
            className="drop-shadow-[0_6px_18px_rgba(37,99,235,0.18)]"
          >
            <rect x="28" y="44" width="84" height="60" rx="8" fill="rgba(37,99,235,0.08)" stroke="rgba(37,99,235,0.50)" strokeWidth="1.8"/>
            <path d="M36 100 L54 72 L68 88 L80 74 L104 100Z" fill="rgba(37,99,235,0.16)" stroke="rgba(37,99,235,0.40)" strokeWidth="1.4" strokeLinejoin="round"/>
            <circle cx="96" cy="58" r="8" fill="rgba(37,99,235,0.22)" stroke="rgba(37,99,235,0.55)" strokeWidth="1.6"/>
            <g stroke="rgba(37,99,235,0.45)" strokeWidth="1.4" strokeLinecap="round">
              <line x1="96" y1="46" x2="96" y2="43"/>
              <line x1="96" y1="70" x2="96" y2="73"/>
              <line x1="84" y1="58" x2="81" y2="58"/>
              <line x1="108" y1="58" x2="111" y2="58"/>
              <line x1="87.5" y1="49.5" x2="85.4" y2="47.4"/>
              <line x1="104.5" y1="66.5" x2="106.6" y2="68.6"/>
              <line x1="104.5" y1="49.5" x2="106.6" y2="47.4"/>
              <line x1="87.5" y1="66.5" x2="85.4" y2="68.6"/>
            </g>
          </svg>
        </div>
      )}

      {extensionDialog && (
        <ExtensionDialog
          request={extensionDialog}
          onRespond={respondToExtensionUi}
        />
      )}

      {extensionCustomUi && (
        <ExtensionCustomPanel
          request={extensionCustomUi}
          onInput={sendExtensionCustomInput}
        />
      )}

      {isEmptyNew ? (
        <div className="chat-workspace-body">
        <div className="new-session-home flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 py-8">
            <div className="my-auto w-full max-w-[720px] text-center">
              <div style={{
                display: "inline-flex", alignItems: "center", justifyContent: "center",
                width: 40, height: 40, marginBottom: 16,
                borderRadius: 12, background: "var(--bg-panel)", color: "var(--text-dim)",
                fontSize: "1.25em", fontWeight: 700, fontFamily: "var(--font-mono)",
              }}>π</div>
              <div style={{ display: "flex", justifyContent: "center", marginBottom: 8 }}>
                <NewSessionUpdateLink label={(version) => t("appUpdate.releaseNotes", { version })} />
              </div>
              <h1 style={{
                margin: 0, fontSize: "var(--text-title)", fontWeight: 500,
                letterSpacing: "-0.02em", color: "var(--text)", lineHeight: "var(--leading-title)",
              }}>
                {homeCwdLabel ? t("chat.homeTitle", { cwd: homeCwdLabel }) : t("chat.homeTitleGeneric")}
              </h1>
              <div style={{
                display: "grid",
                gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, minmax(0, 1fr))",
                gap: 10,
                marginTop: 20,
                textAlign: "left",
              }}>
                {HOME_STARTERS.map(({ key, prompt, skill, icon: Icon, color }) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      chatInputRef?.current?.insertIfEmpty(`/skill:${skill} ${t(prompt)}`);
                    }}
                    style={{
                      display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 10,
                      minHeight: 92, padding: "12px 14px",
                      background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 14,
                      color: "var(--text)", cursor: "pointer", fontSize: "var(--text-ui)", lineHeight: "var(--leading-ui)", textAlign: "left",
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = "var(--bg)"; }}
                  >
                    <Icon size={16} strokeWidth={1.8} color={color} aria-hidden="true" />
                    <span style={{ textWrap: "balance" }}>{t(key)}</span>
                    <span style={{ color: "var(--text-dim)", fontSize: "var(--text-meta)", overflowWrap: "break-word" }}>{t("chat.homeSkill", { skill: skill.replaceAll("-", "-\u200b") })}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="relative mx-auto w-full max-w-[960px]">
            <NoticeShelf notices={notices} align="right" onDismiss={dismissNotice} />
            <GoalPanel
              model={goalModel}
              onAction={(subcommand) => { void runExtensionCommand("goal", subcommand); }}
              onEditSubmit={(objective, editMode) => {
                void runExtensionCommand("goal", editMode === "edit" ? `edit ${objective}` : objective);
              }}
            />
            {chatInputElement}
            <ExtensionStatusBar statuses={visibleStatuses} widgets={footerWidgets} />
          </div>
        </div>
        </div>
      ) : (
      <div className="chat-workspace-body">
        <div className="chat-workspace-main">
        <>
      <div className="relative flex min-w-0 flex-1 overflow-hidden">
        <div
          style={{
            position: "absolute",
            top: 12,
            left: 0,
            right: isMobile ? 0 : CHAT_MINIMAP_WIDTH,
            zIndex: 40,
            padding: `0 ${CHAT_COLUMN_PADDING}px`,
            pointerEvents: "none",
          }}
        >
          <div style={{ maxWidth: 780, margin: "0 auto" }}>
            <NoticeShelf notices={notices} floating align="right" onDismiss={dismissNotice} />
          </div>
        </div>
        <div ref={scrollContainerRef} className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto pt-4 [scrollbar-width:none]">
          <div style={{ minWidth: 0, padding: `0 ${CHAT_COLUMN_PADDING}px` }}>
            <div ref={messageContentRef} onPointerUp={captureQuotedSelection} style={{ width: "100%", minWidth: 0, maxWidth: DESKTOP_TRANSCRIPT_WIDTH, margin: "0 auto" }}>
            <HistoryTranscript
              messages={messages}
              entryIds={entryIds}
              plan={plan}
              visibleCount={visibleCount}
              historyHasMore={historyHasMore}
              loadingOlderHistory={loadingOlderHistory}
              messageRefs={messageRefs}
              lastUserMsgRef={lastUserMsgRef}
              sentinelRef={setSentinelElement}
              onSentinelEvent={runSentinelEvent}
              toolResultsMap={toolResultsMap}
              modelNames={modelNames}
              messageCwd={messageCwd}
              onOpenFile={onOpenFile}
              sessionId={transcriptSessionId}
              isSubagentMode={subagentMode !== undefined}
              sessionBusy={sessionBusy}
              isNew={isNew}
              handleFork={handleFork}
              handleNavigate={handleNavigate}
              handleEditContent={handleEditContent}
              forkingEntryId={forkingEntryId}
              tokenSpeedEnabled={tokenSpeedEnabled}
              t={t}
            />
            {streamState.isStreaming && hasStreamingContent && streamState.streamingMessage && (
              <MessageView message={streamState.streamingMessage as AgentMessage} isStreaming modelNames={modelNames} cwd={messageCwd} onOpenFile={onOpenFile} sessionId={session?.id ?? sessionIdRef.current ?? undefined} tokenSpeedEnabled={tokenSpeedEnabled} toolResults={toolResultsMap} />
            )}

            {agentRunning && agentPhase?.kind === "stopping" && (
              <div className="py-2 text-[13px] text-text-muted">
                <span className="animate-[pulse_1.5s_infinite]">{t("chat.stopping")}</span>
              </div>
            )}
            {agentRunning && !hasStreamingContent && agentPhase && agentPhase.kind !== "stopping" && (
              <div className="break-words py-2 text-[13px] text-text-muted">
                <span className="animate-[pulse_1.5s_infinite]">{phaseLabel(agentPhase, t)}</span>
              </div>
            )}

            {bashRunning && !pendingBash && (
              <div className="py-2 text-[13px] text-text-muted">
                 <span className="animate-[pulse_1.5s_infinite]">{t("chat.runningCommand")}</span>
              </div>
            )}

            {pendingBash && (
              <MessageView
                message={{
                  role: "bashExecution",
                  command: pendingBash.command,
                  output: "",
                  excludeFromContext: pendingBash.excludeFromContext,
                } as BashExecutionMessage}
                sessionId={session?.id ?? sessionIdRef.current ?? undefined}
              />
            )}

            {activeConversationPlanWidget ? (
              <ConversationPlan
                key={session?.id ?? "conversation-plan"}
                widget={activeConversationPlanWidget}
                onRequestItems={() => { void runExtensionCommand("todos-toggle"); }}
              />
            ) : null}

            <div ref={promptAnchorSpacerRef} aria-hidden="true" />

            <div ref={messagesEndRef} />
            </div>
          </div>
        </div>
      </div>

      <div className="relative">
        <GoalPanel
          model={goalModel}
          onAction={(subcommand) => { void runExtensionCommand("goal", subcommand); }}
          onEditSubmit={(objective, editMode) => {
            void runExtensionCommand("goal", editMode === "edit" ? `edit ${objective}` : objective);
          }}
        />
        <div className="relative">
          {!isNearBottom && messages.length > 0 && (
            <button
              type="button"
              className="jump-to-bottom"
              onClick={() => scrollToBottom("smooth")}
              title={t("chat.jumpToBottom")}
              aria-label={t("chat.jumpToBottom")}
            >
              {sessionBusy ? (
                <span className="jump-to-bottom-dots" aria-hidden="true">
                  <i /><i /><i />
                </span>
              ) : (
                <ArrowDown size={16} strokeWidth={2} aria-hidden="true" />
              )}
            </button>
          )}
          {subagentMode !== undefined ? subagentMode.composer : chatInputElement}
        </div>

      {quoteSelectionEnabled && quotedSelection && createPortal(
        <div
          ref={quotePopoverRef}
          role={quoteInputOpen ? "dialog" : "toolbar"}
          aria-label={t(quoteInputOpen ? "chat.newQuoteChat" : "chat.askSelection")}
          style={{
            position: "fixed",
            top: quotedSelection.top,
            left: quotedSelection.left,
            zIndex: 130,
            display: "flex",
            flexWrap: "wrap",
            gap: 3,
            width: quoteInputOpen ? "min(420px, calc(100vw - 16px))" : undefined,
            maxWidth: "calc(100vw - 16px)",
            maxHeight: "calc(var(--app-viewport-height, 100dvh) - 16px)",
            overflowY: "auto",
            padding: quoteInputOpen ? 12 : 3,
            border: "1px solid var(--border)",
            borderRadius: 6,
            background: "var(--bg)",
            boxShadow: "0 2px 10px rgba(0,0,0,0.12)",
          }}
        >
          {quoteInputOpen ? (
            <fieldset
              disabled={quoteSubmitting}
              aria-busy={quoteSubmitting}
              style={{ width: "100%", minWidth: 0, margin: 0, padding: 0, border: "none", display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ flex: 1, minWidth: 0, fontSize: "var(--text-meta)", fontWeight: 600 }}>{t("chat.askInNewChat")}</span>
                <button type="button" className="file-viewer-icon-button" title={t("i18n.close")} aria-label={t("i18n.close")} disabled={quoteSubmitting} onClick={closeQuotedSelection} style={{ border: "none" }}>
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
              <ChatInput
                ref={quoteChatInputRef}
                compact
                onSend={askSelectionInNewChat}
                onAbort={closeQuotedSelection}
                isStreaming={false}
              />
              {quoteError && <div role="alert" style={{ color: "var(--error)", fontSize: "var(--text-meta)", overflowWrap: "anywhere" }}>{quoteError}</div>}
            </fieldset>
          ) : <>
          <button
            type="button"
            className="file-viewer-icon-button"
            title={t("chat.askInCurrent")}
            aria-label={t("chat.askInCurrent")}
            onPointerDown={(event) => event.preventDefault()}
            onClick={askSelectionHere}
            style={{ width: "auto", height: 35, flex: "0 0 auto", gap: 5, padding: "0 10px", border: "none", fontSize: "var(--text-meta)", fontWeight: 500 }}
          >
            <span aria-hidden="true" style={{ fontSize: "var(--text-chat)" }}>@</span>
            <span>{t("chat.askInCurrent")}</span>
          </button>
          {onAskInNewChat && quotedSelection.sourceEntryId && !sessionBusy && (
            <button
              type="button"
              className="file-viewer-icon-button"
              title={t("chat.askInNewChat")}
              aria-label={t("chat.askInNewChat")}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => { setQuoteInputOpen(true); window.getSelection()?.removeAllRanges(); }}
              style={{ width: "auto", height: 35, flex: "0 0 auto", gap: 5, padding: "0 10px", border: "none", fontSize: "var(--text-meta)", fontWeight: 500 }}
            >
              <GitPullRequest size={13} aria-hidden="true" />
              <span>{t("chat.askInNewChat")}</span>
            </button>
          )}
          </>}
        </div>,
        document.body,
      )}
        <ExtensionStatusBar statuses={visibleStatuses} widgets={footerWidgets} />
        </div>
        </>
        </div>
        {isMobile ? null : (
          <Suspense fallback={null}>
            <ChatMinimap
              messages={messages}
              entryIds={entryIds}
              streamingMessage={streamState.streamingMessage}
              scrollContainer={scrollContainerRef}
              messageRefs={messageRefs}
              refRevision={plan}
              windowRevision={visibleCount}
              onRevealHistory={revealHistoryForMinimap}
            />
          </Suspense>
        )}
      </div>
      )}
    </div>
  );
}

function NoticeShelf({ notices, floating = false, align = "left", onDismiss }: { notices: NoticeItem[]; floating?: boolean; align?: "left" | "right"; onDismiss?: (id: string) => void }) {
  const { t } = useI18n();
  if (notices.length === 0) return null;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: align === "right" ? "flex-end" : "stretch",
        marginBottom: floating ? 0 : 10,
        pointerEvents: "none",
      }}
    >
      {notices.map((notice, index) => {
        const color = notice.type === "error"
          ? "var(--error)"
          : notice.type === "warning"
            ? "var(--warning)"
            : notice.type === "success"
              ? "var(--ok)"
              : "var(--accent)";
        return (
          <div
            key={notice.id}
            className="notice-shelf-item"
            role="status"
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 10,
              minHeight: 44,
              marginBottom: index === notices.length - 1 ? 0 : 6,
              borderRadius: 14,
              border: "1px solid color-mix(in srgb, var(--border) 70%, transparent)",
              background: "var(--bg)",
              color: "var(--text-muted)",
              width: "fit-content",
              maxWidth: "min(100%, 620px)",
              boxShadow: floating
                ? "0 1px 2px rgba(15,23,42,0.05), 0 10px 28px -14px rgba(15,23,42,0.24)"
                : "0 1px 2px rgba(15,23,42,0.04), 0 8px 24px -12px rgba(15,23,42,0.10)",
              fontSize: "var(--text-chat)",
              lineHeight: "var(--leading-prose)",
              transformOrigin: "top center",
              animation: notice.exiting
                ? "notice-shelf-out 0.18s ease-in forwards"
                : "notice-shelf-in 0.18s ease-out both",
              padding: "10px 8px 10px 12px",
              pointerEvents: "auto",
            }}
          >
            <span
              style={{
                width: 7,
                height: 7,
                marginTop: 7,
                borderRadius: "50%",
                background: color,
                flexShrink: 0,
              }}
            />
            <span style={{ padding: "2px 0", minWidth: 0, flex: 1, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {notice.message}
            </span>
            {onDismiss ? (
              <button
                type="button"
                className="notice-shelf-dismiss"
                onClick={() => onDismiss(notice.id)}
                title={t("chat.dismissNotice")}
                aria-label={t("chat.dismissNotice")}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 28,
                  height: 28,
                  marginTop: -2,
                  flexShrink: 0,
                  border: "none",
                  background: "none",
                  color: "var(--text-dim)",
                  cursor: "pointer",
                  borderRadius: 8,
                }}
              >
                <X size={14} strokeWidth={2} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

type ExtensionDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;

function ExtensionDialog({
  request,
  onRespond,
}: {
  request: ExtensionDialogRequest;
  onRespond: (request: ExtensionDialogRequest, response: { value: string } | { confirmed: boolean } | { cancelled: true }) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(request.method === "editor" ? request.prefill ?? "" : "");

  useEffect(() => {
    setValue(request.method === "editor" ? request.prefill ?? "" : "");
  }, [request]);

  const submitValue = () => {
    if (request.method === "confirm") {
      onRespond(request, { confirmed: true });
    } else {
      onRespond(request, { value });
    }
  };

  return (
    <DialogShell
      size={request.method === "editor" ? "editor" : "request"}
      title={request.title}
      subtitle={t("chat.extensionRequest")}
      ariaLabel={t("chat.cancel")}
      onClose={() => onRespond(request, { cancelled: true })}
      footer={(
        <>
          <button type="button" className="codex-dialog-button" onClick={() => onRespond(request, { cancelled: true })}>{t("chat.cancel")}</button>
          {request.method === "confirm" ? (
            <button type="button" className="codex-dialog-button" data-variant="primary" onClick={submitValue}>{t("chat.confirm")}</button>
          ) : request.method !== "select" ? (
            <button type="button" className="codex-dialog-button" data-variant="primary" onClick={submitValue}>{t("chat.submit")}</button>
          ) : null}
        </>
      )}
    >
      {request.method === "confirm" && <div className="codex-dialog-message">{request.message}</div>}
      {request.method === "select" && (
        <div
          className="codex-dialog-options"
          onKeyDown={(e) => {
            if (!/^[1-9]$/.test(e.key)) return;
            const option = request.options[Number(e.key) - 1];
            if (option !== undefined) {
              e.preventDefault();
              onRespond(request, { value: option });
            }
          }}
        >
          {request.options.map((option, index) => (
            <button key={option} type="button" className="codex-dialog-option" onClick={() => onRespond(request, { value: option })}>
              <span className="codex-dialog-option-key">{index + 1}</span>
              <span>{option}</span>
            </button>
          ))}
        </div>
      )}
      {request.method === "input" && (
        <input
          className="codex-dialog-input"
          autoFocus
          value={value}
          placeholder={request.placeholder}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submitValue();
          }}
        />
      )}
      {request.method === "editor" && (
        <textarea
          className="codex-dialog-editor"
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submitValue();
          }}
        />
      )}
    </DialogShell>
  );
}

type ExtensionCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;

function renderAnsiLine(line: string, keyPrefix: string): ReactNode[] {
  return parseAnsiLine(line).map((segment, index) => (
    Object.keys(segment.style).length > 0
      ? <span key={`${keyPrefix}-${index}`} style={segment.style}>{segment.text}</span>
      : segment.text
  ));
}

function ExtensionCustomPanel({
  request,
  onInput,
}: {
  request: ExtensionCustomRequest;
  onInput: (request: ExtensionCustomRequest, data: string) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const displayLines = normalizeCustomPanelLines(request.lines);

  useEffect(() => {
    inputRef.current?.focus();
  }, [request.id]);

  return (
    <DialogShell
      size="terminal"
      title={t("chat.extensionPanel")}
      ariaLabel={t("chat.close")}
      onClose={() => onInput(request, "\x03")}
      showClose
      bodyClassName="codex-dialog-terminal-body"
    >
      <textarea
        ref={inputRef}
           aria-label={t("chat.extensionInput")}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onInput(request, "\x03");
              return;
            }
            const data = toTerminalKeyData(event);
            if (!data) return;
            event.preventDefault();
            event.stopPropagation();
            onInput(request, data);
          }}
          onInput={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            const text = event.currentTarget.value;
            event.currentTarget.value = "";
            if (text) onInput(request, text);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const input = event.currentTarget;
            queueMicrotask(() => {
              const text = input.value;
              input.value = "";
              if (text) onInput(request, text);
            });
          }}
          onPaste={(event) => {
            event.preventDefault();
            const text = event.clipboardData.getData("text");
            if (text) onInput(request, asBracketedPaste(text));
          }}
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            padding: 0,
            border: 0,
            opacity: 0,
            pointerEvents: "none",
          }}
        />
      <pre className="codex-dialog-terminal">
          {(displayLines.length ? displayLines : [""]).map((line, index, allLines) => (
            <Fragment key={index}>
              {renderAnsiLine(line, `line-${index}`)}
              {index < allLines.length - 1 ? "\n" : null}
            </Fragment>
          ))}
      </pre>
    </DialogShell>
  );
}
