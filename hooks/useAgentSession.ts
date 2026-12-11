"use client";

import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useReducer } from "react";
import type {
  AgentMessage,
  AssistantMessage,
  AttentionExtensionUiRequest,
  ExtensionStatusItem,
  ExtensionUiRequest,
  ExtensionWidgetItem,
  SessionInfo,
  SessionTreeNode,
  ToolResultMessage,
  UserMessage,
} from "@/lib/types";
import { isBlockingExtensionUiRequest } from "@/lib/browser-notifications";
import { normalizeToolCalls } from "@/lib/normalize";
import { isPromptRejectedError, sendAgentCommand } from "@/lib/agent-client";
import { clearDraft, rekeyDraft, restoreDraftSubmission } from "@/lib/draft-store";
import { nextAutoCompactionEnabled } from "@/lib/auto-compact";
import { getPreferredToolPreset, setPreferredToolPreset } from "@/lib/tool-preset-preference";
import { getToolNamesForPreset, type ToolEntry, type ToolPreset } from "@/lib/tool-presets";
import type { SessionStatsInfo } from "@/lib/pi-types";
import { contextUsageFromAssistant } from "@/lib/conversation-context";
import { absorbOptimisticUserMessage, userMessageKey } from "@/lib/prompt-recovery";
import { AgentEventConnection } from "@/lib/agent-event-connection";
import { getToolExecutionProgress } from "@/lib/tool-execution-progress";
import {
  CHAT_SCROLL_REATTACH_TOLERANCE,
  CHAT_SCROLL_TAIL_TOLERANCE,
  getLiveFollowAttached,
} from "@/lib/chat-lazy-load";
import { SESSION_MESSAGE_WINDOW, historyItemKey, mergeWindowedHistory } from "@/lib/session-window";
import { highestThinkingLevel, resolveSessionThinkingLevel, THINKING_LEVEL_RANK } from "@/lib/thinking-level";
import {
  INITIAL_STREAMING_STATE,
  streamReducer,
  type ClientAssistantMessageEvent,
  type StreamAction,
} from "@/lib/streaming-message";
import { createTextDeltaBatcher } from "@/lib/text-delta-batcher";
import { getSessionLeaseHeartbeatMs } from "@/lib/session-liveness";

function hasPersistableAssistantContent(message: AgentMessage | null | undefined): boolean {
  if (!message || message.role !== "assistant") return false;
  return message.content.some((block) => block.type !== "thinking" || block.thinking.trim() !== "");
}

export interface SessionData {
  sessionId: string;
  filePath: string;
  totalActiveMs: number;
  tree: SessionTreeNode[];
  leafId: string | null;
  context: {
    messages: AgentMessage[];
    entryIds: string[];
    thinkingLevel: string;
    model: { provider: string; modelId: string } | null;
    goal?: import("@/lib/goal-panel").GoalPanelModel | null;
  };
  hasMore?: boolean;
  /** Whether the loaded transcript begins at a complete conversation segment. */
  headAnchored?: boolean;
}

interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

interface CompactCommandResult {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}

interface LastAssistantTextResponse {
  text?: string;
}

type NavigateTreeResult = {
  cancelled?: boolean;
  thinkingLevel?: ThinkingLevelOption;
  model?: SessionData["context"]["model"];
};

type AgentStateResponse = {
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  extensionStatuses?: ExtensionStatusItem[];
  extensionWidgets?: ExtensionWidgetItem[];
  queuedMessages?: { steering?: string[]; followUp?: string[] } | null;
};

export interface QueuedMessages {
  steering: string[];
  followUp: string[];
}

function normalizeQueuedMessages(q?: { steering?: string[]; followUp?: string[] } | null): QueuedMessages {
  return { steering: q?.steering ?? [], followUp: q?.followUp ?? [] };
}

type ExtensionUiDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;
type ExtensionUiCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;
export type NoticeType = "info" | "success" | "warning" | "error";

export type NoticeItem = {
  id: string;
  message: string;
  type: NoticeType;
  exiting?: boolean;
};

type NoticeState = {
  visible: NoticeItem[];
  pending: NoticeItem[];
};

type NoticeAction =
  | { type: "add"; notice: NoticeItem }
  | { type: "mark_oldest_exiting" }
  | { type: "remove"; id: string };

export type AgentPhase =
  | { kind: "waiting_model" }
  | { kind: "waiting_user" }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: { id: string; name: string; progress?: string }[] }
  | { kind: "stopping" }
  | null;

export interface CompactResultInfo {
  reason: "manual" | "threshold" | "overflow" | "auto" | string;
  tokensBefore: number;
  estimatedTokensAfter: number;
}

export interface SlashCommandInfo {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
  sourceInfo?: {
    path: string;
    source: string;
    scope: "user" | "project" | "temporary";
    origin: "package" | "top-level";
    baseDir?: string;
  };
}

export type BuiltinSlashCommandResult =
  | { handled: false }
  | { handled: true; message?: string; error?: string; action?: "openSessionStats" };

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  sessionRunning?: boolean;
  newSessionCwd: string | null;
  newSessionDraftKey: string | null;
  onAgentEnd?: () => void;
  onAttentionNeeded?: (request: AttentionExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo, sourceDraftKey: string) => void;
  onSessionForked?: (newSessionId: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSessionStatsPanelOpen?: () => void;
  setToolPreset?: (preset: ToolPreset | null) => void;
  /** Read-only history mode: never fetch the live agent state for this session. */
  readOnlyHistory?: boolean;
  /** Bumps reload the persisted session context without touching the runtime. */
  historyRefreshGeneration?: number;
}

export type ThinkingLevelOption = "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

function desiredThinkingLevel(
  provider: string,
  modelId: string,
  levels: Record<string, string[]>,
  pins: Record<string, string>,
): ThinkingLevelOption {
  const pin = pins[`${provider}/${modelId}`];
  if (pin) return pin as ThinkingLevelOption;
  return highestThinkingLevel(levels[`${provider}:${modelId}`]);
}

const PROMPT_SETTLE_INITIAL_DELAY_MS = 800;
const PROMPT_SETTLE_POLL_MS = 600;
const PROMPT_SETTLE_MAX_MS = 20_000;
const EVENT_STREAM_IDLE_GRACE_MS = 30_000;
const AGENT_STATE_RECONCILE_MS = 15_000;
const BASH_STATE_RECONCILE_MS = 1_000;
const EVENT_STREAM_READY_TIMEOUT_MS = 60_000;
const EVENT_STREAM_RECONNECT_DELAY_MS = 1_000;
const EVENT_STREAM_STALE_MS = 45_000;
const MAX_NOTICES = 5;
const NOTICE_VISIBLE_MS = 5000;
const NOTICE_EXIT_ANIMATION_MS = 180;
function createNoticeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function markOldestNoticeExiting(notices: NoticeItem[]): NoticeItem[] {
  const index = notices.findIndex((notice) => !notice.exiting);
  if (index === -1) return notices;
  return notices.map((notice, i) => (
    i === index ? { ...notice, exiting: true } : notice
  ));
}

function fillPendingNotices(visible: NoticeItem[], pending: NoticeItem[]): NoticeState {
  let nextVisible = visible;
  let nextPending = pending;
  while (nextPending.length > 0 && nextVisible.length < MAX_NOTICES) {
    const [next, ...rest] = nextPending;
    nextVisible = [...nextVisible, next];
    nextPending = rest;
  }
  if (nextPending.length > 0 && !nextVisible.some((notice) => notice.exiting)) {
    nextVisible = markOldestNoticeExiting(nextVisible);
  }
  return { visible: nextVisible, pending: nextPending };
}

function noticeReducer(state: NoticeState, action: NoticeAction): NoticeState {
  switch (action.type) {
    case "add": {
      if (state.visible.some((notice) => notice.exiting) || state.visible.length >= MAX_NOTICES) {
        return {
          visible: state.visible.some((notice) => notice.exiting)
            ? state.visible
            : markOldestNoticeExiting(state.visible),
          pending: [...state.pending, action.notice],
        };
      }
      return { ...state, visible: [...state.visible, action.notice] };
    }
    case "mark_oldest_exiting":
      return { ...state, visible: markOldestNoticeExiting(state.visible) };
    case "remove": {
      const visible = state.visible.filter((notice) => notice.id !== action.id);
      return fillPendingNotices(visible, state.pending);
    }
    default:
      return state;
  }
}

function readCompactResult(result: unknown, reason: string): CompactResultInfo | null {
  if (!result || typeof result !== "object") return null;
  const r = result as CompactCommandResult;
  if (typeof r.tokensBefore !== "number" || typeof r.estimatedTokensAfter !== "number") return null;
  return { reason, tokensBefore: r.tokensBefore, estimatedTokensAfter: r.estimatedTokensAfter };
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  insertIfEmpty: (content: string) => void;
  replaceMessage: (message: UserMessage) => void;
  prependText: (text: string) => void;
  addImages: (files: File[]) => void;
  rekeyDraft: (previousKey: string, nextKey: string) => void;
  restoreSubmission: (text: string, images?: Array<{ data: string; mimeType: string }>, targetDraftKey?: string) => void;
}

export interface AttachedImage {
  data: string;
  mimeType: string;
  previewUrl: string;
}

type SelectedModel = { provider: string; modelId: string };
type ModelEntry = { id: string; name: string; provider: string };
type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
  thinkingLevelPins?: Record<string, string>;
  initialThinkingLevels?: Record<string, string>;
  modelError?: string;
  modelScopeWarnings?: string[];
};

type SlashCommandsResponse = {
  commands?: SlashCommandInfo[];
};

export function useAgentSession(opts: UseAgentSessionOptions) {
  const {
    session, sessionRunning, newSessionCwd, newSessionDraftKey, onAgentEnd, onAttentionNeeded, onSessionCreated, onSessionForked,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSessionStatsPanelOpen,
  } = opts;

  const isNew = session === null && newSessionCwd !== null;

  const [data, setData] = useState<SessionData | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [error, setError] = useState<string | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [entryIds, setEntryIds] = useState<string[]>([]);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const [streamState, rawDispatch] = useReducer(streamReducer, INITIAL_STREAMING_STATE);
  const streamStateRef = useRef(INITIAL_STREAMING_STATE);
  const dispatch = useCallback((action: StreamAction) => {
    streamStateRef.current = streamReducer(streamStateRef.current, action);
    rawDispatch(action);
  }, []);
  const [agentRunning, setAgentRunning] = useState(false);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<{ command: string; excludeFromContext: boolean } | null>(null);
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  const [modelError, setModelError] = useState<string | null>(null);
  const [modelScopeWarnings, setModelScopeWarnings] = useState<string[]>([]);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>({});
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  const [toolPreset, setToolPreset] = useState<ToolPreset | null>(null);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevelOption>("auto");
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; errorMessage?: string } | null>(null);
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [modelSwitching, setModelSwitching] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactResult, setCompactResult] = useState<CompactResultInfo | null>(null);
  const [agentPhase, setAgentPhase] = useState<AgentPhase>(null);
  const [promptAnchorActive, setPromptAnchorActive] = useState(false);
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [noticeState, dispatchNotice] = useReducer(noticeReducer, { visible: [], pending: [] });
  const [sessionStatsOverride, setSessionStatsOverride] = useState<SessionStatsInfo | null>(null);
  const [extensionDialogQueue, setExtensionDialogQueue] = useState<ExtensionUiDialogRequest[]>([]);
  const extensionDialog = extensionDialogQueue[0] ?? null;
  const extensionDialogCount = extensionDialogQueue.length;
  const [extensionCustomUi, setExtensionCustomUi] = useState<ExtensionUiCustomRequest | null>(null);
  const [extensionStatuses, setExtensionStatuses] = useState<ExtensionStatusItem[]>([]);
  const [extensionWidgets, setExtensionWidgets] = useState<ExtensionWidgetItem[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessages>({ steering: [], followUp: [] });
  const [activeToolResults, setActiveToolResults] = useState<ToolResultMessage[]>([]);

  const eventConnectionRef = useRef<AgentEventConnection | null>(null);
  const eventStreamGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eventStreamGraceGenerationRef = useRef(0);
  const eventStreamGraceActiveRef = useRef(false);
  // Reconnect only while a live run (or its terminal grace) is known. This
  // keeps selecting a persisted transcript from cold-starting an AgentSession.
  const eventStreamDemandRef = useRef(false);
  // Sidebar running snapshots can lag behind a verified idle runtime. Do not
  // let that stale `true` immediately re-upgrade the passive observer lease.
  const idleRuntimeConfirmedRef = useRef(false);
  const previousSessionRunningRef = useRef(Boolean(sessionRunning));
  const eventDemandSessionIdRef = useRef<string | null>(session?.id ?? null);
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  const readOnlyHistoryRef = useRef(Boolean(opts.readOnlyHistory));
  readOnlyHistoryRef.current = Boolean(opts.readOnlyHistory);
  const loadedSessionIdRef = useRef<string | null>(null);
  const historyRefreshSeenRef = useRef(false);
  const entryIdsRef = useRef<string[]>([]);
  const historyHasMoreRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const activeLeafIdRef = useRef<string | null>(null);
  const messagesRef = useRef<AgentMessage[]>([]);
  const loadSessionGenRef = useRef(0);
  const contextLoadGenRef = useRef(0);
  const thinkingSelectionGenRef = useRef(0);
  const thinkingUserChangeGenRef = useRef(0);
  const thinkingSourceRef = useRef<"pending" | "fallback" | "persisted" | "live" | "promoted" | "user">("pending");
  const pendingBranchActivationRef = useRef<{ sid: string; leafId: string } | null>(null);
  const pendingBranchSelectionRef = useRef<Promise<boolean> | null>(null);
  const pendingBranchSendRef = useRef<Promise<boolean> | null>(null);
  entryIdsRef.current = entryIds;
  historyHasMoreRef.current = historyHasMore;
  activeLeafIdRef.current = activeLeafId;
  const replaceMessages = useCallback((next: AgentMessage[] | ((prev: AgentMessage[]) => AgentMessage[])) => {
    const resolved = typeof next === "function" ? next(messagesRef.current) : next;
    messagesRef.current = resolved;
    setMessages(resolved);
  }, []);
  const commitLiveAssistant = useCallback((persistThinkingOnly = false) => {
    textDeltaBatcherRef.current?.flush();
    const live = streamStateRef.current.streamingMessage;
    if (!live?.content.length || (!persistThinkingOnly && !hasPersistableAssistantContent(live))) return;
    const normalized = normalizeToolCalls(live);
    replaceMessages((prev) => {
      const last = prev[prev.length - 1];
      if (last && historyItemKey(last) === historyItemKey(normalized)) return prev;
      return [...prev, normalized];
    });
  }, [replaceMessages]);
  const sessionPropIdRef = useRef<string | null>(session?.id ?? null);
  const sessionRunningRef = useRef(Boolean(sessionRunning));
  const agentRunningRef = useRef(false);
  const sdkAgentActiveRef = useRef(false);
  const rpcPromptPendingRef = useRef(false);
  const notifiedPromptRunIdRef = useRef(-1);
  const bashRunningRef = useRef(false);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentEvent) => void) | null>(null);
  const initialScrollDoneRef = useRef(false);
  const lastUserMsgRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollToUserRef = useRef(false);
  const isNearBottomRef = useRef(true);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const previousScrollTopRef = useRef(0);
  const liveFollowFrameRef = useRef<number | null>(null);
  const textDeltaBatcherRef = useRef<ReturnType<typeof createTextDeltaBatcher> | null>(null);
  if (!textDeltaBatcherRef.current) {
    textDeltaBatcherRef.current = createTextDeltaBatcher(
      (callback) => requestAnimationFrame(callback),
      (id) => cancelAnimationFrame(id),
      (event) => dispatch({ type: "delta", event }),
    );
  }
  const textDeltaBatcher = textDeltaBatcherRef.current;
  const executeBashRef = useRef<(command: string, excludeFromContext: boolean) => Promise<void> | undefined>(undefined);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  const newSessionPromotedRef = useRef(false);
  const newSessionModelOverrideRef = useRef<SelectedModel | null>(null);
  const thinkingLevelOverrideRef = useRef<Exclude<ThinkingLevelOption, "auto"> | null>(null);
  // Explicit choices can match the runtime default and leave no JSONL change entry.
  // Keep them for this tab until a persisted change or live state takes precedence.
  const explicitSessionThinkingRef = useRef(new Map<string, ThinkingLevelOption>());
  const modelLoadGenRef = useRef(0);
  const modelCwdRef = useRef(newSessionCwd ?? session?.cwd ?? "");
  modelCwdRef.current = newSessionCwd ?? session?.cwd ?? "";
  const modelThinkingLevelsRef = useRef<Record<string, string[]>>({});
  const modelThinkingLevelPinsRef = useRef<Record<string, string>>({});
  const initialThinkingLevelsRef = useRef<Record<string, string>>({});
  const sessionModelRef = useRef<{ provider: string; modelId: string } | null>(null);
  const promptRunIdRef = useRef(0);
  const agentLifecycleGenerationRef = useRef(0);
  // Highest prompt generation seen on the SSE wire; terminal events stamped
  // below this were emitted by a run that ended before a newer prompt started.
  const lastPromptGenerationRef = useRef(0);
  const optimisticUserMessageKeyRef = useRef<string | null>(null);
  const modelSwitchPendingRef = useRef(false);
  const draftKeyAliasesRef = useRef(new Map<string, string>());
  const sessionHookMountedRef = useRef(true);

  sessionPropIdRef.current = session?.id ?? null;
  sessionRunningRef.current = Boolean(sessionRunning);
  if (eventDemandSessionIdRef.current !== session?.id) {
    eventDemandSessionIdRef.current = session?.id ?? null;
    idleRuntimeConfirmedRef.current = false;
  }
  if (!sessionRunning || (!previousSessionRunningRef.current && sessionRunning)) {
    idleRuntimeConfirmedRef.current = false;
  }
  previousSessionRunningRef.current = Boolean(sessionRunning);
  eventStreamDemandRef.current = (Boolean(sessionRunning) && !idleRuntimeConfirmedRef.current)
    || agentRunningRef.current
    || bashRunningRef.current
    || isCompacting
    || rpcPromptPendingRef.current
    || eventStreamGraceActiveRef.current;

  if (!eventConnectionRef.current) {
    eventConnectionRef.current = new AgentEventConnection({
      createSource: (sid, mode) => new EventSource(
        `/api/agent/${encodeURIComponent(sid)}/events?mode=${mode}`,
      ),
      onEvent: (event) => handleAgentEventRef.current?.(event as AgentEvent),
      shouldMaintain: (sid, mode) => (
        sessionHookMountedRef.current
        && sessionIdRef.current === sid
        && !readOnlyHistoryRef.current
        && (mode === "passive" || eventStreamDemandRef.current)
      ),
      readinessTimeoutMs: EVENT_STREAM_READY_TIMEOUT_MS,
      reconnectDelayMs: EVENT_STREAM_RECONNECT_DELAY_MS,
      staleAfterMs: EVENT_STREAM_STALE_MS,
      onUnexpectedError: (error) => {
        console.error("Failed to maintain the agent event stream:", error);
      },
    });
  }

  const ensureEventsConnected = useCallback((
    sid: string,
    mode: "passive" | "active",
    force = false,
  ) => eventConnectionRef.current!.ensureConnected(sid, { mode, force }), []);

  const ensureActiveRuntime = useCallback((sid: string, force = false) => (
    ensureEventsConnected(sid, "active", force)
  ), [ensureEventsConnected]);

  const maintainEventsConnected = useCallback((sid: string, mode: "passive" | "active") => {
    eventConnectionRef.current!.maintain(sid, mode);
  }, []);

  const setToolPresetState = opts.setToolPreset ?? setToolPreset;

  useLayoutEffect(() => {
    if (!isNew || sessionIdRef.current) return;
    setToolPresetState(getPreferredToolPreset());
  }, [isNew, setToolPresetState]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const container = scrollContainerRef.current;
    messagesEndRef.current?.scrollIntoView({ behavior });
    if (container) previousScrollTopRef.current = container.scrollTop;
    isNearBottomRef.current = true;
    setIsNearBottom(true);
  }, []);

  const currentModel = currentModelOverride ?? data?.context.model ?? pendingModel ?? null;
  const displayModel = isNew ? (newSessionModel ?? newSessionDefaultModel) : currentModel;
  const composerDraftKey = session?.id ?? newSessionDraftKey ?? undefined;

  const resolveComposerDraftKey = useCallback((key: string | undefined) => {
    if (!key) return undefined;
    let resolved = key;
    const visited = new Set<string>();
    while (!visited.has(resolved)) {
      visited.add(resolved);
      const next = draftKeyAliasesRef.current.get(resolved);
      if (!next) break;
      resolved = next;
    }
    return resolved;
  }, []);

  const restoreSubmission = useCallback((
    text: string,
    images: AttachedImage[] | undefined,
    targetDraftKey: string | undefined,
  ) => {
    const draftImages = images?.map(({ data, mimeType }) => ({ data, mimeType }));
    const destinationDraftKey = resolveComposerDraftKey(targetDraftKey);
    if (
      !sessionHookMountedRef.current
      && !newSessionPromotedRef.current
      && targetDraftKey === newSessionDraftKey
    ) return;
    const input = opts.chatInputRef?.current;
    if (input) {
      input.restoreSubmission(text, draftImages, destinationDraftKey);
    } else if (destinationDraftKey) {
      restoreDraftSubmission(destinationDraftKey, text, draftImages);
    }
  }, [newSessionDraftKey, opts.chatInputRef, resolveComposerDraftKey]);

  const sessionStats = useMemo(() => {
    if (sessionStatsOverride) {
      return { ...sessionStatsOverride, totalActiveMs: data?.totalActiveMs };
    }
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    let cost = 0;
    let userMessages = 0;
    let assistantMessages = 0;
    let toolResults = 0;
    let toolCalls = 0;
    for (const msg of messages) {
      if (msg.role === "user") userMessages += 1;
      if (msg.role === "toolResult") toolResults += 1;
      if (msg.role !== "assistant") continue;
      assistantMessages += 1;
      const u = (msg as import("@/lib/types").AssistantMessage).usage;
      toolCalls += (msg as import("@/lib/types").AssistantMessage).content.filter((c) => c.type === "toolCall").length;
      if (!u) continue;
      tokens.input += u.input ?? 0;
      tokens.output += u.output ?? 0;
      tokens.cacheRead += u.cacheRead ?? 0;
      tokens.cacheWrite += u.cacheWrite ?? 0;
      cost += u.cost?.total ?? 0;
    }
    tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    if (tokens.total === 0 && messages.length === 0) return null;
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: session?.name,
      userMessages,
      assistantMessages,
      toolCalls,
      toolResults,
      totalMessages: messages.length,
      tokens,
      cost,
      totalActiveMs: data?.totalActiveMs,
      ...(contextUsage ? { contextUsage } : {}),
    } satisfies SessionStatsInfo;
  }, [messages, sessionStatsOverride, contextUsage, data?.filePath, data?.totalActiveMs, session?.id, session?.name]);

  const loadSession = useCallback(async (sid: string, showLoading = false, includeState = false, followCurrentLeaf = false, replaceHistory = false) => {
    const gen = ++loadSessionGenRef.current;
    const runId = promptRunIdRef.current;
    const selectionGen = thinkingSelectionGenRef.current;
    const userChangeGen = thinkingUserChangeGenRef.current;
    // A newer transcript load supersedes any in-flight leaf-only response.
    contextLoadGenRef.current += 1;
    let messagesLoaded = false;
    try {
      if (showLoading) setLoading(true);
      const params = new URLSearchParams({
        deferThinking: "1",
        deferMedia: "1",
        deferToolResults: "1",
        // Transcript limits count raw entries; retain the local anchored
        // 80-entry initial page.
        history: "transcript",
        limit: String(SESSION_MESSAGE_WINDOW),
      });
      if (activeLeafIdRef.current && !followCurrentLeaf) params.set("leafId", activeLeafIdRef.current);
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}?${params}`);
      if (res.status === 404) {
        if (gen === loadSessionGenRef.current && runId === promptRunIdRef.current && selectionGen === thinkingSelectionGenRef.current && sessionIdRef.current === sid) {
          setData(null);
          setActiveLeafId(null);
          replaceMessages([]);
          setEntryIds([]);
          setHistoryHasMore(false);
          setError(null);
        }
        return null;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as SessionData;
      if (gen !== loadSessionGenRef.current || runId !== promptRunIdRef.current || selectionGen !== thinkingSelectionGenRef.current || sessionIdRef.current !== sid) return null;
      textDeltaBatcher.flush();
      commitLiveAssistant();
      const incomingIds = d.context.entryIds ?? [];
      const merged = replaceHistory
        ? { items: d.context.messages, entryIds: incomingIds }
        : mergeWindowedHistory(
          messagesRef.current,
          entryIdsRef.current,
          d.context.messages,
          incomingIds,
        );
      // A refresh can retain older pages already loaded in the browser. Keep
      // the anchor metadata for the actual merged head, not the latest API page.
      setData((current) => ({
        ...d,
        headAnchored: replaceHistory || merged.entryIds[0] === incomingIds[0]
          ? d.headAnchored
          : current?.headAnchored,
      }));
      setActiveLeafId(d.leafId);
      replaceMessages(merged.items);
      setEntryIds(merged.entryIds);
      setHistoryHasMore(Boolean(d.hasMore));
      setCurrentModelOverride((current) => modelSwitchPendingRef.current ? current : null);
      setError(null);
      sessionModelRef.current = d.context.model;
      if (userChangeGen === thinkingUserChangeGenRef.current && thinkingSourceRef.current !== "user" && thinkingSourceRef.current !== "live") {
        const persisted = d.context.thinkingLevel;
        const promoted = explicitSessionThinkingRef.current.get(sid);
        const fallback = d.context.model
          ? desiredThinkingLevel(d.context.model.provider, d.context.model.modelId, modelThinkingLevelsRef.current, modelThinkingLevelPinsRef.current)
          : "auto";
        const next = resolveSessionThinkingLevel({ persisted, promoted, fallback }) as ThinkingLevelOption;
        thinkingSourceRef.current = persisted ? "persisted" : promoted ? "promoted" : "fallback";
        setThinkingLevel(next);
      }

      messagesLoaded = true;
      // A foreground load may have been superseded by this background refresh.
      setLoading(false);
      if (!includeState) return null;

      try {
        const stateRes = await fetch(`/api/sessions/${encodeURIComponent(sid)}/state`);
        if (!stateRes.ok) throw new Error(`HTTP ${stateRes.status}`);
        const agentState = await stateRes.json() as { running: boolean; state?: AgentStateResponse };
        if (gen !== loadSessionGenRef.current || runId !== promptRunIdRef.current || selectionGen !== thinkingSelectionGenRef.current || sessionIdRef.current !== sid) return null;

        const liveState = agentState.state;
        if (liveState) {
          if (liveState.contextUsage !== undefined) setContextUsage(liveState.contextUsage ?? null);
          if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt ?? null);
          if (liveState.thinkingLevel !== undefined && userChangeGen === thinkingUserChangeGenRef.current && thinkingSourceRef.current !== "user") {
            thinkingSourceRef.current = "live";
            setThinkingLevel((liveState.thinkingLevel as ThinkingLevelOption) ?? "auto");
          }
          if (liveState.extensionStatuses !== undefined) setExtensionStatuses(liveState.extensionStatuses ?? []);
          if (liveState.extensionWidgets !== undefined) setExtensionWidgets(liveState.extensionWidgets ?? []);
          if (liveState.queuedMessages !== undefined) setQueuedMessages(normalizeQueuedMessages(liveState.queuedMessages));
        } else if (!agentState.running) {
          setQueuedMessages({ steering: [], followUp: [] });
        }
        return agentState;
      } catch (e) {
        console.error("Failed to load agent state:", e);
        return null;
      }
    } catch (e) {
      if (gen === loadSessionGenRef.current && runId === promptRunIdRef.current && selectionGen === thinkingSelectionGenRef.current && sessionIdRef.current === sid) {
        setError(String(e));
      }
      return null;
    } finally {
      if (!messagesLoaded && gen === loadSessionGenRef.current && selectionGen === thinkingSelectionGenRef.current && sessionIdRef.current === sid) setLoading(false);
    }
  // textDeltaBatcher is a stable ref-owned instance; it must be a dependency
  // so the flush inside loadSession always sees the current instance.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [textDeltaBatcher, commitLiveAssistant, replaceMessages]);

  const refreshContextUsage = useCallback((sid: string) => {
    // GET /api/agent/[id] reads a live wrapper if one exists and never starts one.
    fetch(`/api/agent/${encodeURIComponent(sid)}`)
      .then((r) => r.json())
      .then((d: { state?: AgentStateResponse }) => {
        if (sessionIdRef.current !== sid) return;
        if (d.state?.contextUsage !== undefined) setContextUsage(d.state.contextUsage ?? null);
      })
      .catch(() => {});
  }, []);

  const loadContext = useCallback(async (
    sid: string, leafId: string | null, liveLevel?: ThinkingLevelOption,
    liveModel?: SessionData["context"]["model"],
  ): Promise<boolean> => {
    const contextGen = ++contextLoadGenRef.current;
    const selectionGen = thinkingSelectionGenRef.current;
    const userChangeGen = thinkingUserChangeGenRef.current;
    try {
      const params = new URLSearchParams({
        deferThinking: "1",
        deferMedia: "1",
        deferToolResults: "1",
        history: "transcript",
        limit: String(SESSION_MESSAGE_WINDOW),
      });
      if (leafId) params.set("leafId", leafId);
      const url = `/api/sessions/${encodeURIComponent(sid)}/context?${params}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as { context: SessionData["context"]; hasMore?: boolean; headAnchored?: boolean };
      if (sessionIdRef.current !== sid || selectionGen !== thinkingSelectionGenRef.current || contextGen !== contextLoadGenRef.current) return false;
      replaceMessages(d.context.messages);
      setEntryIds(d.context.entryIds ?? []);
      setHistoryHasMore(Boolean(d.hasMore));
      const selectedModel = liveModel !== undefined
        ? liveModel
        : liveLevel === undefined ? d.context.model : sessionModelRef.current;
      sessionModelRef.current = selectedModel;
      setData((current) => current?.sessionId === sid
        ? { ...current, headAnchored: d.headAnchored, context: {
          ...current.context,
          model: selectedModel,
          thinkingLevel: d.context.thinkingLevel,
        } }
        : current);
      const persisted = d.context.thinkingLevel;
      const promoted = explicitSessionThinkingRef.current.get(sid);
      const fallbackModel = selectedModel;
      const fallback = fallbackModel
        ? desiredThinkingLevel(fallbackModel.provider, fallbackModel.modelId, modelThinkingLevelsRef.current, modelThinkingLevelPinsRef.current)
        : "auto";
      if (userChangeGen === thinkingUserChangeGenRef.current) {
        thinkingSourceRef.current = liveLevel !== undefined ? "live" : persisted ? "persisted" : promoted ? "promoted" : "fallback";
        setThinkingLevel(resolveSessionThinkingLevel({ live: liveLevel, persisted, promoted, fallback }) as ThinkingLevelOption);
      }
      return true;
    } catch (e) {
      console.error("Failed to load context:", e);
      return false;
    }
  }, []);

  const loadOlderHistory = useCallback(async () => {
    const sid = sessionIdRef.current;
    const before = entryIdsRef.current[0];
    const selectionGen = thinkingSelectionGenRef.current;
    if (!sid || !before || !historyHasMoreRef.current || loadingOlderRef.current) return 0;
    loadingOlderRef.current = true;
    setLoadingOlderHistory(true);
    try {
      const params = new URLSearchParams({
        deferThinking: "1",
        deferMedia: "1",
        deferToolResults: "1",
        history: "transcript",
        limit: String(SESSION_MESSAGE_WINDOW),
        before,
      });
      if (activeLeafIdRef.current) params.set("leafId", activeLeafIdRef.current);
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/context?${params}`);
      if (sessionIdRef.current !== sid || selectionGen !== thinkingSelectionGenRef.current || entryIdsRef.current[0] !== before) return 0;
      if (res.status === 409) {
        // A compact/migration can rewrite a JSONL while an older page is in
        // flight. Drop stale paged rows before rebuilding the selected path.
        replaceMessages([]);
        setEntryIds([]);
        setHistoryHasMore(false);
        void loadSession(sid);
        return 0;
      }
      if (!res.ok) return 0;
      const d = await res.json() as SessionData;
      if (sessionIdRef.current !== sid || selectionGen !== thinkingSelectionGenRef.current || entryIdsRef.current[0] !== before) return 0;
      const olderMessages = d.context.messages ?? [];
      const olderIds = d.context.entryIds ?? [];
      if (olderIds.length === 0) {
        setHistoryHasMore(false);
        return 0;
      }
      replaceMessages((current) => [...olderMessages, ...current]);
      setEntryIds((current) => [...olderIds, ...current]);
      setHistoryHasMore(Boolean(d.hasMore));
      setData((current) => current?.sessionId === sid ? { ...current, headAnchored: d.headAnchored } : current);
      return olderIds.length;
    } catch (e) {
      console.error("Failed to load older history:", e);
      return 0;
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlderHistory(false);
    }
  }, [loadSession, replaceMessages]);

  const loadTools = useCallback(async (sid: string) => {
    try {
      const tools = await sendAgentCommand<ToolEntry[]>(sid, { type: "get_tools" });
      if (tools && !(isNew && getPreferredToolPreset() == null)) {
        const { getPresetFromTools } = await import("@/lib/tool-presets");
        setToolPresetState(getPresetFromTools(tools));
      }
    } catch (e) {
      console.error("Failed to load tools:", e);
    }
  }, [isNew, setToolPresetState]);

  const promoteNewSession = useCallback((messageCount = 0, firstMessage = "(no messages)") => {
    const sid = sessionIdRef.current;
    if (!isNew || !newSessionCwd || !sid || newSessionPromotedRef.current) return;
    newSessionPromotedRef.current = true;
    const provisionalDraftKey = newSessionDraftKey;
    if (!provisionalDraftKey) return;
    if (provisionalDraftKey !== sid) {
      draftKeyAliasesRef.current.set(provisionalDraftKey, sid);
      const input = opts.chatInputRef?.current;
      if (input) input.rekeyDraft(provisionalDraftKey, sid);
      else rekeyDraft(provisionalDraftKey, sid);
    }
    onSessionCreated?.({
      id: sid,
      path: "",
      cwd: newSessionCwd,
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount,
      firstMessage,
      transient: true,
    }, provisionalDraftKey);
  }, [isNew, newSessionCwd, newSessionDraftKey, onSessionCreated, opts.chatInputRef]);

  const ensureNewSession = useCallback(async () => {
    if (sessionIdRef.current) return sessionIdRef.current;
    if (!isNew || !newSessionCwd) return sessionIdRef.current;
    if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;

    const promise = (async () => {
      // Only send explicit user overrides. The server resolves the current
      // enabledModels scope atomically with AgentSession construction.
      const selectedModel = newSessionModelOverrideRef.current;
      const selectedThinkingLevel = thinkingLevelOverrideRef.current;
      const selectionGen = thinkingSelectionGenRef.current;
      if (selectedModel) setPendingModel(selectedModel);
      const explicitPreset = getPreferredToolPreset();
      const toolNames = explicitPreset ? getToolNamesForPreset(explicitPreset) : undefined;
      const res = await fetch("/api/agent/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: newSessionCwd,
          type: "ensure_session",
          ...(toolNames ? { toolNames } : {}),
          ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
          ...(selectedThinkingLevel
            ? { thinkingLevel: selectedThinkingLevel }
            : {}),
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const result = await res.json() as {
        sessionId: string;
        model?: SelectedModel | null;
        thinkingLevel?: ThinkingLevelOption;
      };
      const realId = result.sessionId;
      if (thinkingSelectionGenRef.current !== selectionGen) return null;
      sessionIdRef.current = realId;
      if (selectedThinkingLevel && thinkingLevelOverrideRef.current === selectedThinkingLevel) {
        explicitSessionThinkingRef.current.set(realId, result.thinkingLevel ?? selectedThinkingLevel);
      }
      if (result.model && newSessionModelOverrideRef.current === selectedModel) {
        setPendingModel(result.model);
        if (!selectedModel) setNewSessionDefaultModel(result.model);
      }
      if (
        result.thinkingLevel
        && thinkingLevelOverrideRef.current === selectedThinkingLevel
      ) {
        thinkingSourceRef.current = "live";
        setThinkingLevel(result.thinkingLevel);
      }
      return realId;
    })();

    ensuringNewSessionRef.current = promise;
    try {
      return await promise;
    } finally {
      ensuringNewSessionRef.current = null;
    }
  }, [isNew, newSessionCwd]);

  const loadSlashCommands = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) {
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    }
    setSlashCommandsLoading(true);
    try {
      await ensureActiveRuntime(sid);
      const data = await sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" });
      const commands = data?.commands ?? [];
      setSlashCommands(commands);
      return commands;
    } catch (e) {
      console.error("Failed to load slash commands:", e);
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    } finally {
      setSlashCommandsLoading(false);
    }
  }, [ensureActiveRuntime, ensureNewSession]);

  const cancelEventStreamGrace = useCallback(() => {
    eventStreamGraceGenerationRef.current += 1;
    eventStreamGraceActiveRef.current = false;
    if (eventStreamGraceTimerRef.current) {
      clearTimeout(eventStreamGraceTimerRef.current);
      eventStreamGraceTimerRef.current = null;
    }
  }, []);

  const closeEvents = useCallback(() => {
    eventConnectionRef.current?.close();
  }, []);

  // Normal history gets a passive, no-lease observer. Upgrade only for a
  // known/live run or explicit runtime intent; readOnlyHistory remains the
  // stronger child-transcript mode that opens no transport at all.
  useEffect(() => {
    if (!session?.id || opts.readOnlyHistory) return;
    const sid = session.id;
    maintainEventsConnected(sid, eventStreamDemandRef.current ? "active" : "passive");
    const timer = setInterval(() => {
      if (sessionIdRef.current !== sid) return;
      maintainEventsConnected(sid, eventStreamDemandRef.current ? "active" : "passive");
    }, getSessionLeaseHeartbeatMs());
    return () => clearInterval(timer);
  }, [maintainEventsConnected, opts.readOnlyHistory, session?.id, sessionRunning]);

  const respondToExtensionUi = useCallback(async (
    request: ExtensionUiDialogRequest,
    response: { value: string } | { confirmed: boolean } | { cancelled: true },
  ) => {
    const sid = sessionIdRef.current;
    setExtensionDialogQueue((current) => current.filter((queued) => queued.id !== request.id));
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_response",
        id: request.id,
        ...response,
      });
    } catch (e) {
      console.error("Failed to send extension UI response:", e);
    }
  }, []);

  const sendExtensionCustomInput = useCallback(async (request: ExtensionUiCustomRequest, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_input",
        id: request.id,
        data,
      });
    } catch (e) {
      console.error("Failed to send extension custom UI input:", e);
    }
  }, []);

  // Run an extension slash command handler (e.g. /todos-toggle) without a model
  // round-trip. Used by widget action buttons; safe no-op when no session.
  // Widget state lives server-side and the SSE stream is only connected while
  // a prompt is running, so pull the fresh widget state back explicitly after
  // the command runs — otherwise the panel would not update until the next turn.
  const runExtensionCommand = useCallback(async (name: string, args?: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await ensureActiveRuntime(sid);
      await sendAgentCommand(sid, { type: "run_command", name, ...(args !== undefined ? { args } : {}) });
      const state = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" });
      if (sessionIdRef.current !== sid) return;
      if (state?.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
      if (state?.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
    } catch (e) {
      console.error(`Failed to run extension command /${name}:`, e);
    }
  }, [ensureActiveRuntime]);

  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType }) => {
    const message = notice.message.trim();
    if (!message) return;
    dispatchNotice({
      type: "add",
      notice: {
        id: notice.id ?? createNoticeId(),
        message,
        type: notice.type ?? "info",
      },
    });
  }, []);

  const dismissNotice = useCallback((id: string) => {
    dispatchNotice({ type: "remove", id });
  }, []);

  const handleExtensionUiRequest = useCallback((request: ExtensionUiRequest) => {
    if (isBlockingExtensionUiRequest(request)) {
      onAttentionNeeded?.({ ...request, sessionId: sessionIdRef.current ?? undefined });
    }

    switch (request.method) {
      case "select":
      case "confirm":
      case "input":
      case "editor":
        setExtensionDialogQueue((current) => current.some((queued) => queued.id === request.id)
          ? current
          : [...current, request]);
        break;
      case "notify": {
        addNotice({
          id: request.id,
          message: request.message,
          type: request.notifyType ?? "info",
        });
        break;
      }
      case "setStatus":
        setExtensionStatuses((prev) => {
          const rest = prev.filter((item) => item.key !== request.statusKey);
          return request.statusText !== undefined
            ? [...rest, { key: request.statusKey, text: request.statusText }]
            : rest;
        });
        break;
      case "setWidget":
        setExtensionWidgets((prev) => {
          const rest = prev.filter((item) => item.key !== request.widgetKey);
          return request.widgetLines
            ? [...rest, {
                key: request.widgetKey,
                lines: request.widgetLines,
                placement: request.widgetPlacement ?? "aboveEditor",
                ...(request.widgetTitle !== undefined ? { title: request.widgetTitle } : {}),
              }]
            : rest;
        });
        break;
      case "setTitle":
        if (request.title) document.title = request.title;
        break;
      case "set_editor_text":
        opts.chatInputRef?.current?.insertText(request.text);
        break;
      case "custom":
        setExtensionCustomUi((current) => {
          if (request.closed) return current?.id === request.id ? null : current;
          return request;
        });
        break;
    }
  }, [addNotice, onAttentionNeeded, opts.chatInputRef]);

  const clearConversationPlanWidget = useCallback(() => {
    setExtensionWidgets((current) => {
      const next = current.filter((widget) => widget.key !== "rpiv-todos");
      return next.length === current.length ? current : next;
    });
  }, []);

  const settleUiStage = useCallback(() => {
    const wasRunning = agentRunningRef.current;
    agentRunningRef.current = false;
    clearConversationPlanWidget();
    setAgentRunning(false);
    setAgentPhase(null);
    setRetryInfo(null);
    setActiveToolResults([]);
    commitLiveAssistant();
    dispatch({ type: "end" });
    return wasRunning;
  }, [clearConversationPlanWidget, commitLiveAssistant]);

  const notifyPromptStage = useCallback((runId: number) => {
    if (notifiedPromptRunIdRef.current === runId) return false;
    notifiedPromptRunIdRef.current = runId;
    onAgentEnd?.();
    return true;
  }, [onAgentEnd]);

  const scheduleEventStreamClose = useCallback((sid: string) => {
    cancelEventStreamGrace();
    eventStreamGraceActiveRef.current = true;
    const generation = eventStreamGraceGenerationRef.current;

    const checkServerIdle = async () => {
      if (
        generation !== eventStreamGraceGenerationRef.current
        || sessionIdRef.current !== sid
        || !eventStreamGraceActiveRef.current
      ) return;

      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;

        const state = data.state;
        const promptActive = Boolean(data.running && state && (state.isStreaming || state.isPromptRunning));
        if (promptActive) {
          eventStreamGraceActiveRef.current = false;
          eventStreamGraceTimerRef.current = null;
          sdkAgentActiveRef.current = Boolean(state?.isStreaming);
          rpcPromptPendingRef.current = Boolean(state?.isPromptRunning);
          agentRunningRef.current = true;
          setAgentRunning(true);
          setAgentPhase(state?.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
          return;
        }

        if (data.running && state?.isCompacting) {
          setIsCompacting(true);
          eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
          return;
        }

        if (data.running && state?.isBashRunning) {
          eventStreamGraceActiveRef.current = false;
          eventStreamGraceTimerRef.current = null;
          bashRunningRef.current = true;
          setBashRunning(true);
          return;
        }

        eventStreamGraceActiveRef.current = false;
        eventStreamGraceTimerRef.current = null;
        idleRuntimeConfirmedRef.current = true;
        eventStreamDemandRef.current = false;
        // The grace window is only for late terminal events. Keep observing
        // the selected transcript, but drop to a no-lease passive transport.
        maintainEventsConnected(sid, "passive");
      } catch {
        // Keep the stream alive while state cannot be verified.
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;
        eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
      }
    };

    eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), EVENT_STREAM_IDLE_GRACE_MS);
  }, [cancelEventStreamGrace, closeEvents, maintainEventsConnected]);

  const finishPromptWithoutStream = useCallback(async (sid: string | null = sessionIdRef.current, runId = promptRunIdRef.current) => {
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (promptRunIdRef.current !== runId || sid !== sessionIdRef.current) return;
    const lifecycleGeneration = agentLifecycleGenerationRef.current;
    const selectionGen = thinkingSelectionGenRef.current;
    try {
      if (sid) {
        await loadSession(sid, false, false, true);
      }
    } finally {
      if (
        promptRunIdRef.current !== runId
        || sid !== sessionIdRef.current
        || selectionGen !== thinkingSelectionGenRef.current
        || lifecycleGeneration !== agentLifecycleGenerationRef.current
      ) return;
      if (sid) refreshContextUsage(sid);
      const promptWasPending = rpcPromptPendingRef.current;
      const agentWasActive = sdkAgentActiveRef.current;
      rpcPromptPendingRef.current = false;
      sdkAgentActiveRef.current = false;
      optimisticUserMessageKeyRef.current = null;
      const wasRunning = settleUiStage();
      if (promptWasPending) {
        notifyPromptStage(runId);
      } else if (agentWasActive && wasRunning) {
        onAgentEnd?.();
      }
      if (sid) scheduleEventStreamClose(sid);
    }
  }, [loadSession, notifyPromptStage, onAgentEnd, refreshContextUsage, scheduleEventStreamClose, settleUiStage]);

  const settleAfterPersistedReload = useCallback(async (sid: string | null, runId: number, notify = false) => {
    if (promptRunIdRef.current !== runId || sid !== sessionIdRef.current) return;
    const lifecycleGeneration = agentLifecycleGenerationRef.current;
    const selectionGen = thinkingSelectionGenRef.current;
    try {
      if (sid) {
        await loadSession(sid, false, false, true);
      }
    } finally {
      // An extension may begin another agent stage while the disk request is
      // in flight, even within the same prompt run. Leave that stage active.
      if (
        promptRunIdRef.current !== runId
        || sid !== sessionIdRef.current
        || selectionGen !== thinkingSelectionGenRef.current
        || lifecycleGeneration !== agentLifecycleGenerationRef.current
        || sdkAgentActiveRef.current
        || rpcPromptPendingRef.current
      ) return;
      const wasRunning = settleUiStage();
      setIsCompacting(false);
      if (sid) {
        refreshContextUsage(sid);
        scheduleEventStreamClose(sid);
      }
      if (notify && wasRunning) onAgentEnd?.();
    }
  }, [loadSession, onAgentEnd, refreshContextUsage, scheduleEventStreamClose, settleUiStage]);

  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();

    while (agentRunningRef.current && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS) {
      if (sessionIdRef.current !== sid || (runId !== undefined && promptRunIdRef.current !== runId)) return;
      try {
        const lifecycleGeneration = agentLifecycleGenerationRef.current;
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (res.ok) {
          const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
          if (sessionIdRef.current !== sid || (runId !== undefined && promptRunIdRef.current !== runId)) return;
          if (lifecycleGeneration !== agentLifecycleGenerationRef.current) continue;
          const state = data.state;
          if (!data.running || !state || (!state.isStreaming && !state.isPromptRunning)) {
            await finishPromptWithoutStream(sid, runId);
            return;
          }
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [finishPromptWithoutStream]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        if (data.state?.isBashRunning) continue;

        await loadSession(sid, false, false, true);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [loadSession]);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_end never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same settlement path used by non-streaming prompts.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (!agentRunningRef.current || sessionIdRef.current !== sid) return;
    const runId = promptRunIdRef.current;
    const lifecycleGeneration = agentLifecycleGenerationRef.current;
    try {
      const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
      if (!res.ok) return;
      const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it.
      if (sessionIdRef.current !== sid || promptRunIdRef.current !== runId || lifecycleGeneration !== agentLifecycleGenerationRef.current) return;
      const state = data.state;
      // Mirror compaction state unconditionally: a missed compaction_end
      // would otherwise leave the "Stop compaction" UI stuck. No state
      // (wrapper destroyed) means nothing is compacting.
      setIsCompacting(state?.isCompacting ?? false);
      setQueuedMessages(normalizeQueuedMessages(state?.queuedMessages));
      if (state?.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
      const busy = data.running && state
        && (state.isStreaming || state.isPromptRunning || state.isCompacting);
      if (busy) {
        idleRuntimeConfirmedRef.current = false;
        sdkAgentActiveRef.current = Boolean(state.isStreaming);
        rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
        maintainEventsConnected(sid, "active");
        return;
      }
      if (!agentRunningRef.current) return;
      if (state) {
        if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
        if (state.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
        if (state.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
      }
      await finishPromptWithoutStream(sid, runId);
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    }
  }, [finishPromptWithoutStream, maintainEventsConnected]);

  // Recovery net for missed SSE events: while the agent is running, verify
  // against the server periodically and whenever the tab returns to the
  // foreground or the network comes back. After a turn, coming back from
  // background still needs a disk reload — live thinking-only rows otherwise
  // stay until a full remount.
  useEffect(() => {
    const sync = () => {
      const sid = sessionIdRef.current;
      if (!sid) return;
      if (agentRunningRef.current) void reconcileAgentState(sid);
      else void loadSession(sid);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") sync();
    };
    const onPageShow = (event: Event) => {
      if ((event as PageTransitionEvent).persisted) onVisible();
    };
    const interval = agentRunning
      ? setInterval(sync, AGENT_STATE_RECONCILE_MS)
      : undefined;
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", sync);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      if (interval) clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", sync);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [agentRunning, loadSession, reconcileAgentState]);

  useEffect(() => {
    agentRunningRef.current = agentRunning;
  }, [agentRunning]);

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    // Drop terminal events stamped with a prompt generation older than the
    // latest accepted prompt. A run finished while the tab was frozen can flush
    // its prompt_done/agent_end after the next prompt already started; without
    // the gate they would settle or overwrite the newer run.
    const acceptsPromptGeneration = (candidate: AgentEvent): boolean => {
      const generation = (candidate as { promptGeneration?: unknown }).promptGeneration;
      if (typeof generation !== "number") return true; // unmarked replay/legacy events pass
      if (generation < lastPromptGenerationRef.current) return false;
      lastPromptGenerationRef.current = generation;
      return true;
    };

    switch (event.type) {
      case "connected": {
        dispatch({ type: "end" });
        if (event.isStreaming === true) {
          idleRuntimeConfirmedRef.current = false;
          cancelEventStreamGrace();
          sdkAgentActiveRef.current = true;
          agentRunningRef.current = true;
          setAgentRunning(true);
          setAgentPhase({ kind: "waiting_model" });
        }
        break;
      }
      case "agent_start":
        idleRuntimeConfirmedRef.current = false;
        cancelEventStreamGrace();
        agentLifecycleGenerationRef.current += 1;
        clearConversationPlanWidget();
        sdkAgentActiveRef.current = true;
        agentRunningRef.current = true;
        setAgentRunning(true);
        setAgentPhase({ kind: "waiting_model" });
        dispatch({ type: "start" });
        break;
      case "agent_end": {
        // One logical prompt can emit multiple agent_end events before retrying,
        // compacting, or continuing messages queued by extension handlers.
        // Keep the stream open until prompt_done/agent_settled and the idle grace.
        if (!agentRunningRef.current || !acceptsPromptGeneration(event)) break;
        textDeltaBatcher.flush();
        commitLiveAssistant();
        setAgentPhase(null);
        setRetryInfo(null);
        dispatch({ type: "end" });
        const finishingRunId = promptRunIdRef.current;
        const finishingLifecycleGeneration = agentLifecycleGenerationRef.current;
        const sid = sessionIdRef.current;
        if (sid) {
          fetch(`/api/agent/${encodeURIComponent(sid)}`)
            .then((r) => r.json())
            .then((d: { state?: AgentStateResponse }) => {
              if (sessionIdRef.current !== sid) return;
              if (d.state?.contextUsage !== undefined) setContextUsage(d.state.contextUsage ?? null);
              if (
                promptRunIdRef.current !== finishingRunId
                || agentLifecycleGenerationRef.current !== finishingLifecycleGeneration
              ) return;
              if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt ?? null);
              if (d.state?.extensionStatuses !== undefined) setExtensionStatuses(d.state.extensionStatuses ?? []);
              if (d.state?.extensionWidgets !== undefined) setExtensionWidgets(d.state.extensionWidgets ?? []);
              // Aborted turns can leave messages queued in pi (delivered with the
              // next turn); dead wrapper (no state) means the queue is gone.
              setQueuedMessages(normalizeQueuedMessages(d.state?.queuedMessages));
            })
            .catch(() => {});
        }
        break;
      }
      case "agent_settled": {
        if (!acceptsPromptGeneration(event)) break;
        const agentWasActive = sdkAgentActiveRef.current;
        sdkAgentActiveRef.current = false;
        if (!agentWasActive || rpcPromptPendingRef.current) break;

        const sid = sessionIdRef.current;
        void settleAfterPersistedReload(sid, promptRunIdRef.current, true);
        break;
      }
      case "prompt_done":
        {
          if (!acceptsPromptGeneration(event)) break;
          const runId = promptRunIdRef.current;
          const promptWasPending = rpcPromptPendingRef.current;
          rpcPromptPendingRef.current = false;
          optimisticUserMessageKeyRef.current = null;
          const firstNotification = notifyPromptStage(runId);
          if (!promptWasPending && !firstNotification) break;

          const sid = sessionIdRef.current;
          // An extension-injected agent may already have started before the
          // command's prompt_done. Keep that active stage visible and let its
          // agent_settled event perform the next completion transition.
          if (!sdkAgentActiveRef.current) {
            void settleAfterPersistedReload(sid, runId);
          }
        }
        break;
      case "prompt_error":
        addNotice({ type: "error", message: (event.errorMessage as string | undefined) ?? "Command failed" });
        break;
      case "extension_error":
        addNotice({
          type: "error",
          message: (event.error as string | undefined) ?? "Extension command failed",
        });
        break;
      case "message_start":
      case "message_update": {
        // Ignore streaming events arriving after this run already finished
        // (e.g. SSE data buffered while the tab was frozen, flushed after
        // reconcile) — they would resurrect a ghost streaming bubble.
        if (!agentRunningRef.current) break;
        if (event.type === "message_start") {
          const msg = event.message as AgentMessage | undefined;
          if (msg?.role === "user") break;
          if (msg?.role === "assistant") {
            dispatch({ type: "snapshot", message: msg });
            if (msg.content.length > 0) setAgentPhase(null);
          } else if (msg) {
            setAgentPhase(null);
          }
        } else {
          const delta = event.assistantMessageEvent as ClientAssistantMessageEvent | undefined;
          if (delta) {
            if (delta.type === "text_delta") {
              textDeltaBatcher.push(delta);
            } else {
              textDeltaBatcher.flush();
              dispatch({ type: "delta", event: delta });
            }
            if (delta.type !== "toolcall_start" && delta.type !== "toolcall_delta") {
              setAgentPhase(null);
            }
          }
          const usage = event.usage;
          if (usage && typeof usage === "object") {
            setContextUsage((prev) => {
              const next = contextUsageFromAssistant(usage, prev?.contextWindow ?? 0);
              if (!next) return prev;
              if (prev && prev.tokens === next.tokens && prev.percent === next.percent) return prev;
              return next;
            });
          }
        }
        // Live-follow the streaming output only when the user is already near
        // the bottom of the message list. If they scrolled up, leave them there.
        if (!pendingScrollToUserRef.current && isNearBottomRef.current && liveFollowFrameRef.current === null) {
          // Defer the scroll so React has time to update the DOM with the new
          // streaming content; otherwise scrollIntoView may target stale layout.
          liveFollowFrameRef.current = requestAnimationFrame(() => {
            liveFollowFrameRef.current = null;
            if (isNearBottomRef.current) scrollToBottom("auto");
          });
        }
        break;
      }
      case "message_end": {
        // Same late-event guard: after reconcile finished this run,
        // loadSession already loaded this message from the session file —
        // appending it again would duplicate it.
        if (!agentRunningRef.current) break;
        textDeltaBatcher.flush();
        const completed = event.message as AgentMessage | undefined;
        if (completed && completed.role === "user") {
          // The initial prompt is already on screen. Pi 0.87 can emit a system
          // message before that echo, so the optimistic bubble is not always last.
          // A later same-text queue delivery has no optimistic key and still renders.
          const delivered = normalizeToolCalls(completed);
          const optimisticKey = optimisticUserMessageKeyRef.current;
          optimisticUserMessageKeyRef.current = null;
          replaceMessages((prev) => absorbOptimisticUserMessage(prev, delivered, optimisticKey));
        } else if (completed) {
          replaceMessages((prev) => [...prev, normalizeToolCalls(completed)]);
          if (completed.role === "assistant") {
            const usage = (completed as AssistantMessage).usage;
            setContextUsage((prev) => contextUsageFromAssistant(usage, prev?.contextWindow ?? 0, completed.stopReason) ?? prev);
          }
        }
        dispatch({ type: "end" });
        setAgentPhase({ kind: "waiting_model" });
        break;
      }
      case "tool_execution_start": {
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          if (!tools.some((t) => t.id === id)) tools.push({ id, name });
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "tool_execution_update": {
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        const progress = getToolExecutionProgress(event.partialResult);
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          const existing = tools.find((tool) => tool.id === id);
          const updated = {
            id,
            name: name || existing?.name || "tool",
            progress: progress ?? existing?.progress,
          };
          return {
            kind: "running_tools",
            tools: [...tools.filter((tool) => tool.id !== id), updated],
          };
        });
        break;
      }
      case "tool_execution_end": {
        const id = event.toolCallId as string;
        const result = event.result as ToolResultMessage | undefined;
        if (result) {
          setActiveToolResults((prev) => {
            const next = prev.filter((item) => item.toolCallId !== result.toolCallId);
            next.push(result);
            return next;
          });
        }
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((t) => t.id !== id);
          if (tools.length === 0) return { kind: "waiting_model" };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "thinking_level_changed":
        if (typeof event.level === "string" && THINKING_LEVEL_RANK.includes(event.level as (typeof THINKING_LEVEL_RANK)[number])) {
          thinkingSourceRef.current = "live";
          setThinkingLevel(event.level as ThinkingLevelOption);
        }
        break;
      case "queue_update":
        setQueuedMessages({
          steering: [...((event.steering as string[] | undefined) ?? [])],
          followUp: [...((event.followUp as string[] | undefined) ?? [])],
        });
        break;
      case "auto_retry_start":
        setRetryInfo({ attempt: event.attempt as number, maxAttempts: event.maxAttempts as number, errorMessage: event.errorMessage as string | undefined });
        break;
      case "auto_retry_end":
        setRetryInfo(null);
        break;
      case "auto_compaction_start":
      case "compaction_start":
        setIsCompacting(true);
        setCompactError(null);
        setCompactResult(null);
        break;
      case "auto_compaction_end":
      case "compaction_end":
        setIsCompacting(false);
        if (event.errorMessage) {
          setCompactError(event.errorMessage as string);
          setCompactResult(null);
        } else if (!event.aborted) {
          setCompactResult(readCompactResult(event.result, (event.reason as string | undefined) ?? "auto"));
          if (sessionIdRef.current) {
            loadSession(sessionIdRef.current);
            refreshContextUsage(sessionIdRef.current);
          }
        }
        break;
      case "ui_prompt_start":
        setAgentPhase({ kind: "waiting_user" });
        break;
      case "ui_prompt_end":
        setAgentPhase((prev) => prev?.kind === "waiting_user" ? { kind: "waiting_model" } : prev);
        break;
      case "extension_ui_request":
        handleExtensionUiRequest(event as ExtensionUiRequest);
        break;
    }
  }, [addNotice, cancelEventStreamGrace, clearConversationPlanWidget, commitLiveAssistant, handleExtensionUiRequest, loadSession, notifyPromptStage, refreshContextUsage, replaceMessages, scrollToBottom, settleAfterPersistedReload]);
  handleAgentEventRef.current = handleAgentEvent;

  const handleSend = useCallback(async (message: string, images?: AttachedImage[]) => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length) return;
    if (pendingBranchSelectionRef.current) {
      const pendingSelection = pendingBranchSelectionRef.current;
      if (pendingBranchSendRef.current === pendingSelection) {
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
      pendingBranchSendRef.current = pendingSelection;
      try {
        const ready = await pendingSelection;
        if (!ready || (session && sessionIdRef.current !== session.id)) {
          restoreSubmission(message, images, composerDraftKey);
          addNotice({ type: "error", message: "Failed to switch branch before sending" });
          return;
        }
      } finally {
        if (pendingBranchSendRef.current === pendingSelection) pendingBranchSendRef.current = null;
      }
    }
    if (agentRunningRef.current || bashRunningRef.current) {
      restoreSubmission(message, images, composerDraftKey);
      return;
    }
    const isSlashCommandPrompt = !images?.length && trimmedMessage.startsWith("/");

    const isBashCommand = !images?.length && trimmedMessage.startsWith("!");
    if (isBashCommand) {
      const isExcluded = trimmedMessage.startsWith("!!");
      const bashCmd = (isExcluded ? trimmedMessage.slice(2) : trimmedMessage.slice(1)).trim();
      if (!bashCmd) {
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
      await executeBashRef.current?.(bashCmd, isExcluded);
      return;
    }

    const promptRunId = promptRunIdRef.current + 1;
    const submissionSelectionGen = thinkingSelectionGenRef.current;
    cancelEventStreamGrace();
    rpcPromptPendingRef.current = true;

    const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
    const userMsg: AgentMessage = {
      role: "user",
      content: imageBlocks?.length
        ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
        : message,
      timestamp: Date.now(),
    };
    replaceMessages((prev) => [...prev, userMsg]);
    optimisticUserMessageKeyRef.current = userMessageKey(userMsg);
    promptRunIdRef.current = promptRunId;
    agentLifecycleGenerationRef.current += 1;
    clearConversationPlanWidget();
    agentRunningRef.current = true;
    idleRuntimeConfirmedRef.current = false;
    eventStreamDemandRef.current = true;
    setAgentRunning(true);
    setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "waiting_model" });
    dispatch({ type: "start" });
    pendingScrollToUserRef.current = true;

    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    let sentSessionId: string | null = null;
    let promptRequestStarted = false;

    try {
      if (isNew && newSessionCwd) {
        const selectedModel = newSessionModel;
        const existingSid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        const sid = existingSid ?? await ensureNewSession();

        if (!sid) throw new Error("Unable to create a session for the prompt");
        if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== submissionSelectionGen) {
          throw new Error("Session changed before the prompt started");
        }
        sentSessionId = sid;
        if (selectedModel) {
          setPendingModel(selectedModel);
          if (existingSid) {
            const result = await sendAgentCommand<{ thinkingLevel?: ThinkingLevelOption }>(sid, {
              type: "set_model", provider: selectedModel.provider, modelId: selectedModel.modelId,
            });
            if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== submissionSelectionGen) {
              throw new Error("Session changed before the prompt started");
            }
            const selectedLevel = thinkingLevelOverrideRef.current
              ?? (modelThinkingLevelPinsRef.current[`${selectedModel.provider}/${selectedModel.modelId}`] as ThinkingLevelOption | undefined);
            if (selectedLevel && selectedLevel !== result.thinkingLevel) {
              const applied = await sendAgentCommand<{ level?: ThinkingLevelOption }>(sid, { type: "set_thinking_level", level: selectedLevel });
              if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== submissionSelectionGen) {
                throw new Error("Session changed before the prompt started");
              }
              setThinkingLevel(applied?.level ?? selectedLevel);
            } else if (result.thinkingLevel !== undefined) {
              setThinkingLevel(result.thinkingLevel);
            }
          }
        }
        await ensureActiveRuntime(sid, true);
        if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== submissionSelectionGen) {
          throw new Error("Session changed before the prompt started");
        }
        promptRequestStarted = true;
        const promptResult = await sendAgentCommand<{ promptGeneration?: number } | null>(sid, {
          type: "prompt",
          message,
          ...(piImages?.length ? { images: piImages } : {}),
        });
        if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== submissionSelectionGen) return;
        if (typeof promptResult?.promptGeneration === "number") {
          lastPromptGenerationRef.current = promptResult.promptGeneration;
        }
        promoteNewSession(1, message);
      } else if (session) {
        sentSessionId = session.id;
        await ensureActiveRuntime(session.id, true);
        if (sessionIdRef.current !== session.id) throw new Error("Session changed before the prompt started");
        const pendingBranch = pendingBranchActivationRef.current;
        if (pendingBranch?.sid === session.id) {
          const navigation = await sendAgentCommand<NavigateTreeResult>(session.id, {
            type: "navigate_tree", targetId: pendingBranch.leafId,
          });
          if (navigation?.cancelled) throw new Error("Unable to activate the selected branch");
          if (sessionIdRef.current !== session.id) throw new Error("Session changed during branch activation");
          pendingBranchActivationRef.current = null;
          thinkingUserChangeGenRef.current += 1;
          if (navigation?.model !== undefined) {
            sessionModelRef.current = navigation.model;
            setData((current) => current?.sessionId === session.id
              ? { ...current, context: { ...current.context, model: navigation.model ?? null } }
              : current);
          }
          if (navigation?.thinkingLevel !== undefined) {
            thinkingSourceRef.current = "live";
            setThinkingLevel(navigation.thinkingLevel);
          }
        }
        promptRequestStarted = true;
        const promptResult = await sendAgentCommand<{ promptGeneration?: number } | null>(session.id, {
          type: "prompt",
          message,
          ...(piImages?.length ? { images: piImages } : {}),
        });
        if (sessionIdRef.current !== session.id || thinkingSelectionGenRef.current !== submissionSelectionGen) return;
        if (typeof promptResult?.promptGeneration === "number") {
          lastPromptGenerationRef.current = promptResult.promptGeneration;
        }
      } else {
        throw new Error("No active session for the prompt");
      }
      if (isSlashCommandPrompt && sentSessionId) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
      }
    } catch (e) {
      console.error("Failed to send message:", e);
      if (submissionSelectionGen !== thinkingSelectionGenRef.current) {
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
      const definitivelyRejected = !promptRequestStarted || isPromptRejectedError(e);
      // A transport/proxy failure after dispatch is ambiguous: the server may
      // have accepted the prompt before the response was lost. Keep SSE alive
      // until server state confirms the run is idle.
      if (!definitivelyRejected && sentSessionId) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
        return;
      }
      rpcPromptPendingRef.current = false;
      replaceMessages((prev) => {
        const optimisticIndex = prev.lastIndexOf(userMsg);
        return optimisticIndex === -1
          ? prev
          : [...prev.slice(0, optimisticIndex), ...prev.slice(optimisticIndex + 1)];
      });
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      restoreSubmission(message, images, composerDraftKey);
      optimisticUserMessageKeyRef.current = null;
      // Rejection only describes this submission. Another tab or an event we
      // missed may still have a real run active for the same session, so keep
      // its SSE connection until server state says the wrapper is idle.
      if (sentSessionId) {
        void reconcileAgentState(sentSessionId);
        return;
      }
      agentRunningRef.current = false;
      closeEvents();
      setAgentRunning(false);
      setAgentPhase(null);
      dispatch({ type: "end" });
    }
  }, [isNew, newSessionCwd, newSessionModel, session, ensureNewSession, ensureActiveRuntime, promoteNewSession, waitForPromptSettlement, addNotice, cancelEventStreamGrace, clearConversationPlanWidget, closeEvents, composerDraftKey, reconcileAgentState, replaceMessages, restoreSubmission]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean) => {
    if (agentRunningRef.current || bashRunningRef.current) return;
    const inputText = `${excludeFromContext ? "!!" : "!"}${command}`;
    bashRunningRef.current = true;
    setPendingBash({ command, excludeFromContext });
    setBashRunning(true);
    try {
      const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
      if (!sid) throw new Error("Unable to create a session for the shell command");
      await ensureActiveRuntime(sid);
      await sendAgentCommand(sid, {
        type: "bash",
        command,
        excludeFromContext,
      });
      await loadSession(sid);
      promoteNewSession(1, inputText);
    } catch (e) {
      console.error("Failed to execute shell command:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      restoreSubmission(inputText, undefined, composerDraftKey);
    } finally {
      bashRunningRef.current = false;
      setPendingBash(null);
      setBashRunning(false);
    }
  }, [addNotice, composerDraftKey, ensureActiveRuntime, ensureNewSession, loadSession, promoteNewSession, restoreSubmission, session]);
  executeBashRef.current = executeBash;

  const handleAbort = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    setAgentPhase({ kind: "stopping" });
    if (bashRunningRef.current) {
      try {
        await ensureActiveRuntime(sid);
        await sendAgentCommand(sid, { type: "abort_bash" });
      } catch (e) {
        console.error("Failed to abort bash:", e);
        setAgentPhase({ kind: "running_command" });
      }
      return;
    }
    try {
      await ensureActiveRuntime(sid);
      await sendAgentCommand(sid, { type: "abort" });
    } catch (e) {
      console.error("Failed to abort:", e);
      setAgentPhase({ kind: "waiting_model" });
    }
  }, [ensureActiveRuntime]);

  const handleFork = useCallback(async (entryId: string) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    setForkingEntryId(entryId);
    try {
      await ensureActiveRuntime(sid);
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
        type: "fork",
        entryId,
      });
      const { cancelled, newSessionId } = result ?? {};
      if (!cancelled && newSessionId) {
        onSessionForked?.(newSessionId);
      }
    } catch (e) {
      console.error("Fork failed:", e);
    } finally {
      setForkingEntryId(null);
    }
  }, [ensureActiveRuntime, onSessionForked]);

  const trackBranchSelection = useCallback(async (work: () => Promise<boolean>) => {
    const pending = work();
    pendingBranchSelectionRef.current = pending;
    try {
      return await pending;
    } finally {
      if (pendingBranchSelectionRef.current === pending) pendingBranchSelectionRef.current = null;
    }
  }, []);

  const handleNavigate = useCallback(async (entryId: string) => {
    if (bashRunningRef.current) return;
    if (agentRunningRef.current || rpcPromptPendingRef.current || sdkAgentActiveRef.current) {
      addNotice({ type: "warning", message: "Wait for the current response before switching branches" });
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid) return;
    const selectionGen = ++thinkingSelectionGenRef.current;
    loadSessionGenRef.current += 1;
    contextLoadGenRef.current += 1;
    await trackBranchSelection(async () => {
      let liveLevel: ThinkingLevelOption | undefined;
      let liveModel: SessionData["context"]["model"] | undefined;
      try {
        await ensureActiveRuntime(sid);
        if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== selectionGen) return false;
        const result = await sendAgentCommand<NavigateTreeResult>(sid, { type: "navigate_tree", targetId: entryId });
        if (result?.cancelled) return false;
        liveLevel = result?.thinkingLevel;
        liveModel = result?.model;
      } catch (error) {
        console.error("Branch switch failed:", error);
        addNotice({ type: "error", message: `Failed to switch branch: ${error instanceof Error ? error.message : String(error)}` });
        return false;
      }
      if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== selectionGen) return false;
      pendingBranchActivationRef.current = null;
      activeLeafIdRef.current = entryId;
      setActiveLeafId(entryId);
      return loadContext(sid, entryId, liveLevel, liveModel);
    });
  }, [addNotice, ensureActiveRuntime, loadContext, trackBranchSelection]);

  const handleLeafChange = useCallback(async (leafId: string | null) => {
    if (bashRunningRef.current) return;
    if (agentRunningRef.current || rpcPromptPendingRef.current || sdkAgentActiveRef.current) {
      addNotice({ type: "warning", message: "Wait for the current response before switching branches" });
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid) return;
    const selectionGen = ++thinkingSelectionGenRef.current;
    loadSessionGenRef.current += 1;
    contextLoadGenRef.current += 1;
    await trackBranchSelection(async () => {
      let liveLevel: ThinkingLevelOption | undefined;
      let liveModel: SessionData["context"]["model"] | undefined;
      if (leafId && sessionRunningRef.current) {
        try {
          await ensureActiveRuntime(sid);
          if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== selectionGen) return false;
          const result = await sendAgentCommand<NavigateTreeResult>(sid, { type: "navigate_tree", targetId: leafId });
          if (result?.cancelled) return false;
          liveLevel = result?.thinkingLevel;
          liveModel = result?.model;
        } catch (error) {
          console.error("Branch switch failed:", error);
          addNotice({ type: "error", message: `Failed to switch branch: ${error instanceof Error ? error.message : String(error)}` });
          return false;
        }
      }
      if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== selectionGen) return false;
      // Cold history browsing stays read-only; activate the selected leaf only
      // when the user actually sends a prompt and a runtime is already needed.
      pendingBranchActivationRef.current = leafId && liveLevel === undefined ? { sid, leafId } : null;
      activeLeafIdRef.current = leafId;
      setActiveLeafId(leafId);
      return loadContext(sid, leafId, liveLevel, liveModel);
    });
  }, [addNotice, ensureActiveRuntime, loadContext, trackBranchSelection]);

  const applyDesiredThinkingLevel = useCallback(async (sid: string, provider: string, modelId: string, serverLevel: ThinkingLevelOption | undefined, userGen: number) => {
    const selectionGen = thinkingSelectionGenRef.current;
    const stillCurrent = () => sessionIdRef.current === sid
      && thinkingSelectionGenRef.current === selectionGen
      && thinkingUserChangeGenRef.current === userGen;
    const desired = desiredThinkingLevel(
      provider,
      modelId,
      modelThinkingLevelsRef.current,
      modelThinkingLevelPinsRef.current,
    );
    if (desired !== "auto" && desired !== serverLevel) {
      await ensureActiveRuntime(sid);
      if (!stillCurrent()) return;
      const applied = await sendAgentCommand<{ level?: ThinkingLevelOption }>(sid, { type: "set_thinking_level", level: desired });
      if (!stillCurrent()) return;
      thinkingSourceRef.current = "live";
      setThinkingLevel(applied?.level ?? desired);
      return;
    }
    if (serverLevel !== undefined && stillCurrent()) {
      thinkingSourceRef.current = "live";
      setThinkingLevel(serverLevel);
    }
  }, [ensureActiveRuntime]);

  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    if (isNew) {
      const selectedModel = { provider, modelId };
      const previousModel = newSessionModel;
      const previousOverride = newSessionModelOverrideRef.current;
      const previousPendingModel = pendingModel;
      newSessionModelOverrideRef.current = selectedModel;
      setNewSessionModel(selectedModel);
      setPendingModel(selectedModel);
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) {
        if (thinkingLevelOverrideRef.current === null) {
          // With missing model metadata, "auto" leaves the level to the SDK at startup.
          setThinkingLevel((initialThinkingLevelsRef.current[`${provider}/${modelId}`] as ThinkingLevelOption | undefined) ?? "auto");
        }
        return;
      }
      const selectionGen = thinkingSelectionGenRef.current;
      let modelApplied = false;
      try {
        await ensureActiveRuntime(sid);
        if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== selectionGen) return;
        const result = await sendAgentCommand<{ thinkingLevel?: ThinkingLevelOption }>(sid, { type: "set_model", provider, modelId });
        modelApplied = true;
        if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== selectionGen) return;
        sessionModelRef.current = { provider, modelId };
        const selectedLevel = thinkingLevelOverrideRef.current
          ?? (modelThinkingLevelPinsRef.current[`${provider}/${modelId}`] as ThinkingLevelOption | undefined);
        if (selectedLevel && selectedLevel !== result.thinkingLevel) {
          const applied = await sendAgentCommand<{ level?: ThinkingLevelOption }>(sid, { type: "set_thinking_level", level: selectedLevel });
          if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== selectionGen) return;
          thinkingSourceRef.current = "live";
          setThinkingLevel(applied?.level ?? selectedLevel);
        } else if (result.thinkingLevel !== undefined) {
          thinkingSourceRef.current = "live";
          setThinkingLevel(result.thinkingLevel);
        }
      } catch (e) {
        if (sessionIdRef.current === sid && thinkingSelectionGenRef.current === selectionGen && newSessionModelOverrideRef.current === selectedModel) {
          if (!modelApplied) {
            newSessionModelOverrideRef.current = previousOverride;
            setNewSessionModel(previousModel);
            setPendingModel(previousPendingModel);
          } else {
            try {
              const state = await sendAgentCommand<{ thinkingLevel?: ThinkingLevelOption }>(sid, { type: "get_state" });
              if (sessionIdRef.current === sid && thinkingSelectionGenRef.current === selectionGen
                && newSessionModelOverrideRef.current === selectedModel && state.thinkingLevel !== undefined) {
                thinkingSourceRef.current = "live";
                setThinkingLevel(state.thinkingLevel);
              }
            } catch { /* The next state reconciliation will read the applied level. */ }
          }
          addNotice({ type: "error", message: `Failed to switch model: ${e instanceof Error ? e.message : String(e)}` });
        }
        console.error("Failed to set model:", e);
      }
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid || modelSwitchPendingRef.current) return;
    const target = { provider, modelId };
    const previousOverride = currentModelOverride;
    const previousThinkingLevel = thinkingLevel;
    loadSessionGenRef.current += 1;
    modelSwitchPendingRef.current = true;
    const selectionGen = thinkingSelectionGenRef.current;
    const modelUserGen = ++thinkingUserChangeGenRef.current;
    thinkingSourceRef.current = "user";
    setCurrentModelOverride(target);
    setModelSwitching(true);
    const abandonSwitch = () => {
      if (sessionIdRef.current !== sid) return;
      setCurrentModelOverride(previousOverride);
      if (thinkingUserChangeGenRef.current === modelUserGen && thinkingSourceRef.current === "user") {
        thinkingSourceRef.current = "fallback";
      }
    };
    try {
      await ensureActiveRuntime(sid);
      if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== selectionGen) {
        abandonSwitch();
        return;
      }
      const result = await sendAgentCommand<{ thinkingLevel?: ThinkingLevelOption }>(sid, { type: "set_model", provider, modelId });
      if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== selectionGen) {
        abandonSwitch();
        return;
      }
      sessionModelRef.current = target;
      if (thinkingUserChangeGenRef.current === modelUserGen) {
        await applyDesiredThinkingLevel(sid, provider, modelId, result.thinkingLevel, modelUserGen);
        if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== selectionGen) {
          abandonSwitch();
          return;
        }
        if (thinkingUserChangeGenRef.current === modelUserGen) thinkingUserChangeGenRef.current += 1;
      }
    } catch (e) {
      if (sessionIdRef.current !== sid || thinkingSelectionGenRef.current !== selectionGen) return;
      console.error("Failed to set model:", e);
      modelSwitchPendingRef.current = false;
      if (thinkingUserChangeGenRef.current === modelUserGen) {
        thinkingUserChangeGenRef.current += 1;
        thinkingSourceRef.current = "fallback";
        setThinkingLevel(previousThinkingLevel);
      }
      setCurrentModelOverride(previousOverride);
      addNotice({
        type: "error",
        message: `Failed to switch model: ${e instanceof Error ? e.message : String(e)}`,
      });
      // A failed response can still follow a server-side write (for example, a
      // dropped connection), so let the live state or session file settle both model and thinking.
      await loadSession(sid, false, true);
    } finally {
      modelSwitchPendingRef.current = false;
      setModelSwitching(false);
    }
  }, [addNotice, applyDesiredThinkingLevel, currentModelOverride, ensureActiveRuntime, isNew, loadSession, newSessionModel, pendingModel, setNewSessionModel, thinkingLevel]);

  const handleCompact = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || isCompacting) return;
    setIsCompacting(true);
    setCompactError(null);
    setCompactResult(null);
    try {
      await ensureActiveRuntime(sid);
      const result = await sendAgentCommand<CompactCommandResult>(sid, { type: "compact" });
      setCompactResult(readCompactResult(result, "manual"));
      await loadSession(sid, true);
      refreshContextUsage(sid);
    } catch (e) {
      setCompactError(e instanceof Error ? e.message : String(e));
      setCompactResult(null);
    } finally {
      setIsCompacting(false);
    }
  }, [ensureActiveRuntime, isCompacting, loadSession, refreshContextUsage]);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    const requestGen = ++modelLoadGenRef.current;
    const modelsUrl = modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models";
    const res = await fetch(modelsUrl, signal ? { signal } : undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json() as ModelsResponse;
    if (signal?.aborted || requestGen !== modelLoadGenRef.current || modelCwdRef.current !== modelCwd) return;
    setModelNames(d.models);
    setModelError(d.modelError ?? null);
    setModelScopeWarnings(d.modelScopeWarnings ?? []);
    const nextLevels = d.thinkingLevels ?? {};
    const nextPins = d.thinkingLevelPins ?? {};
    setModelThinkingLevels(nextLevels);
    setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
    modelThinkingLevelsRef.current = nextLevels;
    modelThinkingLevelPinsRef.current = nextPins;
    initialThinkingLevelsRef.current = d.initialThinkingLevels ?? {};
    const nextModelList = d.modelList ?? [];
    setModelList(nextModelList);
    const defaultMatch = d.defaultModel
      ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
      : undefined;
    const defaultDisplayModel = defaultMatch ?? nextModelList[0];
    const selectedModel = newSessionModelOverrideRef.current;
    if (isNew && !sessionIdRef.current) {
      setNewSessionDefaultModel(defaultDisplayModel ? { provider: defaultDisplayModel.provider, modelId: defaultDisplayModel.id } : null);
      if (thinkingLevelOverrideRef.current === null) {
        const displayModel = nextModelList.find((m) => m.id === selectedModel?.modelId && m.provider === selectedModel?.provider) ?? defaultDisplayModel;
        const preview = displayModel
          ? initialThinkingLevelsRef.current[`${displayModel.provider}/${displayModel.id}`]
          : undefined;
        setThinkingLevel((preview ?? "auto") as ThinkingLevelOption);
      }
    } else if (sessionIdRef.current && sessionModelRef.current &&
      (thinkingSourceRef.current === "pending" || thinkingSourceRef.current === "fallback")) {
      // Model metadata may arrive after the transcript. Fill only its fallback;
      // persisted, user-selected and live levels remain authoritative.
      const { provider, modelId } = sessionModelRef.current;
      const next = desiredThinkingLevel(provider, modelId, nextLevels, nextPins);
      thinkingSourceRef.current = "fallback";
      setThinkingLevel(next);
    }
  }, [isNew, newSessionCwd, session?.cwd]);

  const handleBuiltinSlashCommand = useCallback(async (text: string): Promise<BuiltinSlashCommandResult> => {
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const sid = sessionIdRef.current ?? await ensureNewSession();
    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else if (result.action !== "openSessionStats") {
        addNotice({ type: "success", message: result.message ?? "Command completed" });
      }
      return result;
    };

    try {
      switch (commandName) {
        case "auto-compact": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const state = await sendAgentCommand<{ autoCompactionEnabled?: boolean }>(sid, { type: "get_state" });
          const enabled = nextAutoCompactionEnabled(state?.autoCompactionEnabled !== false, args);
          if (enabled === null) return complete({ handled: true, error: "Usage: /auto-compact [on|off]" });
          await sendAgentCommand(sid, { type: "set_auto_compaction", enabled });
          return complete({ handled: true, message: enabled ? "Auto compaction on" : "Auto compaction off" });
        }

        case "compact": {
          if (!sid || isCompacting) return complete({ handled: true, error: "No active session to compact" });
          setIsCompacting(true);
          setCompactError(null);
          setCompactResult(null);
          await ensureActiveRuntime(sid);
          const result = await sendAgentCommand<CompactCommandResult>(sid, {
            type: "compact",
            ...(args ? { customInstructions: args } : {}),
          });
          setCompactResult(readCompactResult(result, "manual"));
          if (await loadSession(sid, true)) promoteNewSession();
          refreshContextUsage(sid);
          return complete({ handled: true, message: "Compacted context" });
        }

        case "mcp-connect": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          await ensureActiveRuntime(sid);
          const result = await sendAgentCommand<{ connected?: string[]; requested?: string | null }>(sid, {
            type: "mcp_connect",
            ...(args ? { server: args } : {}),
          });
          const connected = result?.connected ?? [];
          if (args && connected.length === 0) {
            return complete({ handled: true, error: `No MCP server named "${args}" to connect` });
          }
          return complete({
            handled: true,
            message: connected.length ? `MCP connected: ${connected.join(", ")}` : "No MCP servers configured",
          });
        }

        case "reload": {
          if (!sid) return complete({ handled: true, error: "No active session to reload" });
          await ensureActiveRuntime(sid);
          await sendAgentCommand(sid, { type: "reload" });
          await Promise.all([
            loadSession(sid, false, true),
            loadTools(sid),
            loadSlashCommands(),
            loadModels(),
          ]);
          return complete({ handled: true, message: "Reloaded session resources" });
        }

        case "name": {
          if (!sid) return complete({ handled: true, error: "No active session to name" });
          if (!args) return complete({ handled: true, error: "Usage: /name <name>" });
          await ensureActiveRuntime(sid);
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          if (await loadSession(sid)) promoteNewSession();
          return complete({ handled: true, message: `Session renamed to ${args}` });
        }

        case "session": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          await ensureActiveRuntime(sid);
          const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
          if (stats) {
            setSessionStatsOverride(stats);
          }
          onSessionStatsPanelOpen?.();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "copy": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          await ensureActiveRuntime(sid);
          const data = await sendAgentCommand<LastAssistantTextResponse>(sid, { type: "get_last_assistant_text" });
          const textToCopy = data?.text ?? "";
          if (!textToCopy) return complete({ handled: true, error: "No assistant message to copy" });
          await navigator.clipboard.writeText(textToCopy);
          return complete({ handled: true, message: "Copied last assistant message" });
        }

        default:
          return { handled: false };
      }
    } catch (e) {
      return complete({ handled: true, error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (commandName === "compact") setIsCompacting(false);
    }
  }, [addNotice, ensureActiveRuntime, ensureNewSession, isCompacting, loadModels, loadSession, loadSlashCommands, loadTools, promoteNewSession, onSessionStatsPanelOpen, refreshContextUsage]);

  // Let AgentSession.prompt decide atomically whether to queue against the
  // current run or start a new turn if it settled while the request was in
  // flight. Direct steer/followUp calls can strand a message in an idle queue.
  const sendStreamingPrompt = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
  ) => {
    const sid = sessionIdRef.current;
    const restore = () => restoreSubmission(message, images, composerDraftKey);
    if (!sid) {
      restore();
      addNotice({ type: "error", message: "No active session for the queued message" });
      return;
    }
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    try {
      await ensureActiveRuntime(sid);
      await sendAgentCommand(sid, {
        type: "prompt",
        message,
        streamingBehavior: behavior,
        ...(piImages?.length ? { images: piImages } : {}),
      });
    } catch (e) {
      console.error("Failed to submit streaming prompt:", e);
      // A transport failure after dispatch is ambiguous: the server may have
      // accepted the queued prompt before the response was lost. Restoring in
      // that case would invite a duplicate turn.
      if (isPromptRejectedError(e)) restore();
      addNotice({
        type: "error",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }, [addNotice, composerDraftKey, ensureActiveRuntime, restoreSubmission]);

  const handleSteer = useCallback(async (message: string, images?: AttachedImage[]) => {
    await sendStreamingPrompt(message, "steer", images);
  }, [sendStreamingPrompt]);

  const handlePromptWithStreamingBehavior = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
  ) => {
    await sendStreamingPrompt(message, behavior, images);
  }, [sendStreamingPrompt]);

  const handleFollowUp = useCallback(async (message: string, images?: AttachedImage[]) => {
    await sendStreamingPrompt(message, "followUp", images);
  }, [sendStreamingPrompt]);

  const handleClearCompactFeedback = useCallback(() => {
    setCompactError(null);
    setCompactResult(null);
  }, []);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await ensureActiveRuntime(sid);
      await sendAgentCommand(sid, { type: "abort_compaction" });
    } catch (e) {
      console.error("Failed to abort compaction:", e);
    }
  }, [ensureActiveRuntime]);

  const handleRecallQueue = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await ensureActiveRuntime(sid);
      const result = await sendAgentCommand<{ steering?: string[]; followUp?: string[] }>(sid, { type: "clear_queue" });
      // clearQueue also emits an empty queue_update, but that only reaches us
      // while SSE is connected — clear locally so idle recalls update the UI.
      setQueuedMessages({ steering: [], followUp: [] });
      const texts = [...(result?.steering ?? []), ...(result?.followUp ?? [])];
      if (texts.length > 0) {
        opts.chatInputRef?.current?.prependText(texts.join("\n\n"));
      }
    } catch (e) {
      console.error("Failed to recall queued messages:", e);
      addNotice({ type: "error", message: "Failed to recall queued messages" });
    }
  }, [opts.chatInputRef, addNotice, ensureActiveRuntime]);

  const applyQueueResult = useCallback((result: QueuedMessages | null) => {
    if (result) setQueuedMessages(normalizeQueuedMessages(result));
  }, []);

  const handleQueueRemoveItem = useCallback(async (kind: "steering" | "followUp", text: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await ensureActiveRuntime(sid);
      applyQueueResult(await sendAgentCommand<QueuedMessages>(sid, { type: "queue_remove", kind, text }));
    } catch (e) {
      console.error("Failed to remove queued message:", e);
      addNotice({ type: "error", message: "Failed to remove queued message" });
    }
  }, [applyQueueResult, addNotice, ensureActiveRuntime]);

  const handleQueueEditItem = useCallback(async (kind: "steering" | "followUp", text: string, replacement: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await ensureActiveRuntime(sid);
      applyQueueResult(await sendAgentCommand<QueuedMessages>(sid, { type: "queue_edit", kind, text, replacement }));
    } catch (e) {
      console.error("Failed to edit queued message:", e);
      addNotice({ type: "error", message: "Failed to edit queued message" });
    }
  }, [applyQueueResult, addNotice, ensureActiveRuntime]);

  const handleQueueSteerItem = useCallback(async (kind: "steering" | "followUp", text: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await ensureActiveRuntime(sid);
      applyQueueResult(await sendAgentCommand<QueuedMessages>(sid, { type: "queue_steer_item", kind, text }));
    } catch (e) {
      console.error("Failed to steer queued message:", e);
      addNotice({ type: "error", message: "Failed to interject queued message" });
    }
  }, [applyQueueResult, addNotice, ensureActiveRuntime]);

  const handleSteerAllQueued = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await ensureActiveRuntime(sid);
      applyQueueResult(await sendAgentCommand<QueuedMessages>(sid, { type: "queue_steer_all" }));
    } catch (e) {
      console.error("Failed to interject all queued messages:", e);
      addNotice({ type: "error", message: "Failed to interject queued messages" });
    }
  }, [applyQueueResult, addNotice, ensureActiveRuntime]);

  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {
    const sid = sessionIdRef.current;
    const selectionGen = thinkingSelectionGenRef.current;
    const userChangeGen = ++thinkingUserChangeGenRef.current;
    const previousLevel = thinkingLevel;
    const previousSource = thinkingSourceRef.current;
    thinkingSourceRef.current = "user";
    setThinkingLevel(level);
    if (isNew) thinkingLevelOverrideRef.current = level === "auto" ? null : level;
    if (level === "auto") {
      if (sid) explicitSessionThinkingRef.current.delete(sid);
      return; // "auto" leaves pi's current setting untouched
    }
    const targetSid = sid ?? await ensuringNewSessionRef.current;
    if (!targetSid || sessionIdRef.current !== targetSid || thinkingSelectionGenRef.current !== selectionGen) return;
    try {
      await ensureActiveRuntime(targetSid);
      if (sessionIdRef.current !== targetSid || thinkingSelectionGenRef.current !== selectionGen || thinkingUserChangeGenRef.current !== userChangeGen) return;
      const result = await sendAgentCommand<{ level?: ThinkingLevelOption }>(targetSid, { type: "set_thinking_level", level });
      if (sessionIdRef.current !== targetSid || thinkingSelectionGenRef.current !== selectionGen || thinkingUserChangeGenRef.current !== userChangeGen) return;
      const applied = result?.level ?? level;
      explicitSessionThinkingRef.current.set(targetSid, applied);
      thinkingUserChangeGenRef.current += 1;
      thinkingSourceRef.current = "live";
      setThinkingLevel(applied);
    } catch (e) {
      if (sessionIdRef.current === targetSid && thinkingSelectionGenRef.current === selectionGen && thinkingUserChangeGenRef.current === userChangeGen) {
        thinkingUserChangeGenRef.current += 1;
        thinkingSourceRef.current = previousSource;
        setThinkingLevel(previousLevel);
        void loadSession(targetSid, false, true);
      }
      console.error("Failed to set thinking level:", e);
    }
  }, [ensureActiveRuntime, isNew, loadSession, thinkingLevel]);

  const handleToolPresetChange = useCallback(async (preset: ToolPreset) => {
    const toolNames = getToolNamesForPreset(preset);
    setPreferredToolPreset(preset);
    setToolPresetState(preset);
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    try {
      await ensureActiveRuntime(sid);
      await sendAgentCommand(sid, { type: "set_tools", toolNames });
      maintainEventsConnected(sid, "active");
    } catch (e) {
      console.error("Failed to set tools:", e);
    }
  }, [ensureActiveRuntime, maintainEventsConnected, setToolPresetState]);

  const scrollUserMsgToTop = useCallback(() => {
    const container = scrollContainerRef.current;
    const el = lastUserMsgRef.current;
    if (!container || !el) return;
    const elAbsTop = el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const targetTop = Math.min(Math.max(0, elAbsTop - 16), maxScrollTop);

    if (liveFollowFrameRef.current !== null) {
      cancelAnimationFrame(liveFollowFrameRef.current);
      liveFollowFrameRef.current = null;
    }
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    previousScrollTopRef.current = targetTop;
    container.scrollTo({ top: targetTop, behavior: "auto" });
  }, []);

  const handleScrollPositionChange = useCallback(() => {
    const container = scrollContainerRef.current;
    if (container) {
      const { scrollTop, clientHeight, scrollHeight } = container;
      const isAgentRunning = agentRunningRef.current;
      const wasAttached = isNearBottomRef.current;
      const isAttached = getLiveFollowAttached(
        wasAttached,
        previousScrollTopRef.current,
        scrollTop,
        clientHeight,
        scrollHeight,
        isAgentRunning
          ? CHAT_SCROLL_REATTACH_TOLERANCE
          : CHAT_SCROLL_TAIL_TOLERANCE,
      );
      isNearBottomRef.current = isAttached;
      setIsNearBottom(isAttached);
      previousScrollTopRef.current = scrollTop;
      if (!wasAttached && isAttached && isAgentRunning) {
        scrollToBottom("auto");
      } else if (!isAttached && liveFollowFrameRef.current !== null) {
        cancelAnimationFrame(liveFollowFrameRef.current);
        liveFollowFrameRef.current = null;
      }
    }
  }, [scrollToBottom]);

  // Load session on mount
  useEffect(() => {
    sessionHookMountedRef.current = true;
    return () => {
      sessionHookMountedRef.current = false;
      const abandonedDraftKey = isNew ? newSessionDraftKey : null;
      if (abandonedDraftKey) {
        queueMicrotask(() => {
          if (!sessionHookMountedRef.current && !newSessionPromotedRef.current) {
            clearDraft(abandonedDraftKey);
          }
        });
      }
      if (liveFollowFrameRef.current !== null) {
        cancelAnimationFrame(liveFollowFrameRef.current);
        liveFollowFrameRef.current = null;
      }
      textDeltaBatcher.dispose();
      bashRecoveryIdRef.current += 1;
      cancelEventStreamGrace();
      closeEvents();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const sid = session?.id ?? null;
    if (loadedSessionIdRef.current === sid) return;
    const previousId = loadedSessionIdRef.current;
    const ownPromotion = Boolean(sid && previousId === null && newSessionPromotedRef.current && sessionIdRef.current === sid);
    loadedSessionIdRef.current = sid;
    historyRefreshSeenRef.current = false;
    initialScrollDoneRef.current = false;
    pendingBranchActivationRef.current = null;
    pendingBranchSelectionRef.current = null;
    pendingBranchSendRef.current = null;
    thinkingSelectionGenRef.current += 1;
    contextLoadGenRef.current += 1;
    thinkingLevelOverrideRef.current = null;
    if (!ownPromotion) {
      promptRunIdRef.current += 1;
      thinkingSourceRef.current = "pending";
      sessionModelRef.current = null;
      lastPromptGenerationRef.current = 0;
      optimisticUserMessageKeyRef.current = null;
      setThinkingLevel("auto");
    }

    if (previousId) {
      closeEvents();
      cancelEventStreamGrace();
      textDeltaBatcher.flush();
      bashRecoveryIdRef.current += 1;
      sdkAgentActiveRef.current = false;
      rpcPromptPendingRef.current = false;
      agentRunningRef.current = false;
      bashRunningRef.current = false;
      setAgentRunning(false);
      setBashRunning(false);
      setAgentPhase(null);
      setRetryInfo(null);
      setIsCompacting(false);
      setCompactError(null);
      setCompactResult(null);
      setContextUsage(null);
      setSystemPrompt(null);
      setExtensionStatuses([]);
      setExtensionWidgets([]);
      setExtensionDialogQueue([]);
      setExtensionCustomUi(null);
      setQueuedMessages({ steering: [], followUp: [] });
      setActiveToolResults([]);
      setForkingEntryId(null);
      setCurrentModelOverride(null);
      setPendingModel(null);
      dispatch({ type: "end" });
    }

    if (!sid) {
      sessionIdRef.current = null;
      activeLeafIdRef.current = null;
      setData(null);
      setActiveLeafId(null);
      replaceMessages([]);
      setEntryIds([]);
      setHistoryHasMore(false);
      setLoading(false);
      return;
    }

    sessionIdRef.current = sid;
    activeLeafIdRef.current = null;
    setActiveLeafId(null);
    // Keep the previous session visible behind the loading veil, while every
    // superseding fetch merges against only the newly selected session.
    if (!ownPromotion) messagesRef.current = [];
    setEntryIds([]);
    setHistoryHasMore(false);

    void loadSession(sid, true, !opts.readOnlyHistory, true, true).then((agentState) => {
      if (sessionIdRef.current !== sid) return;
      if (agentState?.running) {
        loadTools(sid);
        if (agentState.state?.isStreaming || agentState.state?.isPromptRunning) {
          sdkAgentActiveRef.current = Boolean(agentState.state.isStreaming);
          rpcPromptPendingRef.current = Boolean(agentState.state.isPromptRunning);
          agentRunningRef.current = true;
          setAgentRunning(true);
          setAgentPhase(agentState.state.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
          dispatch({ type: "resume" });
          void maintainEventsConnected(sid, "active");
          if (!agentState.state.isStreaming && agentState.state.isPromptRunning) {
            void waitForPromptSettlement(sid);
          }
        }
        if (agentState.state?.isBashRunning) {
          bashRunningRef.current = true;
          setBashRunning(true);
          void waitForBashSettlement(sid);
        }
      }
      if (agentState?.state) {
        if (agentState.state.isCompacting !== undefined) setIsCompacting(agentState.state.isCompacting);
        if (agentState.state.contextUsage !== undefined) setContextUsage(agentState.state.contextUsage ?? null);
        if (agentState.state.systemPrompt !== undefined) setSystemPrompt(agentState.state.systemPrompt ?? null);
        if (agentState.state.extensionStatuses !== undefined) setExtensionStatuses(agentState.state.extensionStatuses ?? []);
        if (agentState.state.extensionWidgets !== undefined) setExtensionWidgets(agentState.state.extensionWidgets ?? []);
        if (agentState.state.queuedMessages !== undefined) setQueuedMessages(normalizeQueuedMessages(agentState.state.queuedMessages));
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.id]);

  // Read-only history mode: reload the persisted session context whenever the
  // subagent tree snapshot advances. This path never fetches the live agent
  // state, never connects child SSE, and never starts a child runtime.
  useEffect(() => {
    if (!opts.readOnlyHistory || !session?.id || opts.historyRefreshGeneration === undefined) return;
    if (!historyRefreshSeenRef.current) {
      // The mount load already fetched the initial context.
      historyRefreshSeenRef.current = true;
      return;
    }
    void loadSession(session.id, false, false);
  }, [opts.readOnlyHistory, opts.historyRefreshGeneration, loadSession, session?.id]);

  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    if (!onBranchDataChange) return;
    onBranchDataChange(data?.tree ?? [], activeLeafId, handleLeafChange);
  }, [data?.tree, activeLeafId, handleLeafChange, onBranchDataChange]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    previousScrollTopRef.current = container.scrollTop;
    container.addEventListener("scroll", handleScrollPositionChange, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScrollPositionChange);
    };
  }, [messages.length, loading, handleScrollPositionChange]);

  useEffect(() => {
    if (!agentRunning) setPromptAnchorActive(false);
  }, [agentRunning]);

  useLayoutEffect(() => {
    if (messages.length > 0) {
      if (pendingScrollToUserRef.current) {
        pendingScrollToUserRef.current = false;
        initialScrollDoneRef.current = true;
        scrollUserMsgToTop();
      } else if (!initialScrollDoneRef.current) {
        initialScrollDoneRef.current = true;
        scrollToBottom("instant");
      } else if (!agentRunningRef.current && isNearBottomRef.current) {
        scrollToBottom("auto");
      }
    }
  }, [messages.length, agentRunning, scrollToBottom, scrollUserMsgToTop]);

  // Load model list
  useEffect(() => {
    const controller = new AbortController();
    loadModels(controller.signal).catch((e) => {
      if (e instanceof DOMException && e.name === "AbortError") return;
    });
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  useEffect(() => {
    if (!compactResult) return;
    const t = setTimeout(() => setCompactResult(null), 10_000);
    return () => clearTimeout(t);
  }, [compactResult]);

  useEffect(() => {
    if (noticeState.visible.length === 0) return;
    const exiting = noticeState.visible.find((notice) => notice.exiting);
    if (exiting) {
      const t = setTimeout(() => {
        dispatchNotice({ type: "remove", id: exiting.id });
      }, NOTICE_EXIT_ANIMATION_MS);
      return () => clearTimeout(t);
    }
    const oldest = noticeState.visible[0];
    if (!oldest) return;
    const t = setTimeout(() => {
      dispatchNotice({ type: "mark_oldest_exiting" });
    }, NOTICE_VISIBLE_MS);
    return () => clearTimeout(t);
  }, [noticeState.visible]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);

  return {
    // State
    data, loading, error, activeLeafId, messages, entryIds, historyHasMore, loadingOlderHistory, streamState,
    agentRunning, modelNames, modelList, modelError, modelScopeWarnings, modelThinkingLevels, modelThinkingLevelMaps, newSessionModel, toolPreset, thinkingLevel,
    retryInfo, contextUsage, systemPrompt, forkingEntryId,
    isCompacting, compactError, compactResult, currentModel, displayModel, modelSwitching, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages, activeToolResults,
    notices: noticeState.visible, dismissNotice, extensionDialog, extensionDialogCount, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput, runExtensionCommand,
    isAutoModelSelection: isNew && newSessionModel === null,
    agentPhase,
    isNew,
    promptAnchorActive,
    isNearBottom,
    // Refs
    sessionIdRef, messagesEndRef, scrollContainerRef,
    lastUserMsgRef, pendingScrollToUserRef, initialScrollDoneRef,
    // Actions
    handleSend, handleAbort, handleFork, handleNavigate, handleModelChange,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    handleClearCompactFeedback,
    handleRecallQueue,
    handleQueueRemoveItem, handleQueueEditItem, handleQueueSteerItem, handleSteerAllQueued,
    handleBuiltinSlashCommand,
    handleToolPresetChange, handleThinkingLevelChange, loadTools, loadSlashCommands, loadOlderHistory, setActiveLeafId, setData, setMessages,
    scrollToBottom, scrollUserMsgToTop,
    dispatch, setAgentRunning, setForkingEntryId,
    bashRunning, pendingBash,
    // Subscriptions
    handleAgentEventRef,
  };
}
