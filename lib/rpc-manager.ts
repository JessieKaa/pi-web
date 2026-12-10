import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { createAgentSessionFromServices, createAgentSessionServices, createCodemodeExtension, createMcpExtension, createToolSearchExtension, getAgentDir, initTheme, SessionManager, SettingsManager, Theme } from "@earendil-works/pi-coding-agent";
import type { CacheWarmingMode } from "@earendil-works/pi-coding-agent";
import { queueModesFromGlobal, type QueueMode } from "./queue-modes";
import { canReachIndirectMcpTools, filterReachableMcpServers } from "./mcp-reachability";
import { loadMcpConfigForSession } from "./mcp-runtime-config";
import { createLazyMcpRegistrar, type LazyMcpControls, type LazyMcpServer } from "./mcp-lazy";
import { resolveMaxIdleSessions, selectSessionsToEvict } from "./session-lru";
import { KeybindingsManager as TuiKeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { randomUUID } from "crypto";
import { existsSync, realpathSync, statSync, writeFileSync } from "fs";
import { resolve } from "path";
import { validateAgentImages } from "./image-attachments";
import { invalidateModelsCache } from "./models-cache";
import { adoptCustomModels } from "./custom-model-scope";
import { preferAgentsMdContextFiles } from "./context-files";
import { resolveVisibleModels, selectInitialModelScope } from "./model-scope";
import {
  createProjectCommandBashExtension,
  createProjectCommandBashOperations,
  preferUserBashExtension,
} from "./project-command-env";
import { buildSessionTranscript, cacheSessionPath, getSessionEntries, invalidateSessionListCache, readSessionHeader, resolveSessionPath } from "./session-reader";
import { expandSessionReferences, SESSION_REFERENCE_TOKEN_RE, sessionReferenceTranscript } from "./session-reference";
import { getProjectTrustStatus, projectTrustReloadOptions } from "./project-trust";
import { persistExplicitStartupPreferences } from "./startup-preferences";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike, ExtensionUiContextLike, ToolInfo, UIPromptKind } from "./pi-types";
import { CODING_BUILTIN_TOOLS } from "./tool-presets";
import type {
  ExtensionUiRequest,
  ExtensionUiResponse,
  ExtensionWidgetItem,
  SessionEntry,
  SessionInfo,
  SessionMessageEntry,
} from "./types";
import { createHeadlessCustomUiTui, DEFAULT_CUSTOM_UI_COLUMNS, type HeadlessCustomUiTui } from "./custom-ui-terminal";
import { createEmbeddedHostCompatExtension, installEmbeddedHostCompat } from "./embedded-host-compat";
import { createSubagentExtension, preferPiWebSubagentExtension } from "./subagent-extension";
import {
  listSubagentProfiles,
  readSubagentSessionResources,
  SUBAGENT_CONTROL_TOOL_NAMES,
} from "./subagents";
import { createSubagentController } from "./subagent-runtime";
import { clearSubagentNotificationsForParent } from "./subagent-notifications";
import { isBuiltInSubagentsEnabled } from "./subagent-settings";
import { closeAllAgentEventStreams } from "./agent-event-stream";
import { createReasoningRouterExtension } from "./reasoning-router";
import { createSystemPromptOverride, createSystemPromptOverrideExtension, type SystemPromptOverride } from "./system-prompt-override";
import { isSessionLeaseActive, leaseExpiresAt } from "./session-liveness";

// ============================================================================
// Types
// ============================================================================

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

async function expandReferencedMessage(message: string): Promise<string> {
  if (!new RegExp(SESSION_REFERENCE_TOKEN_RE).test(message)) return message;
  return expandSessionReferences(message, async (id, maxChars) => {
    try {
      const file = await resolveSessionPath(id);
      if (!file) return null;
      const header = readSessionHeader(file);
      if (!header || header.id.toLowerCase() !== id) return null;
      const entries = getSessionEntries(file);
      const leafId = (header as typeof header & { leafId?: string }).leafId ?? entries.at(-1)?.id;
      const transcript = buildSessionTranscript(entries, leafId);
      const fitTranscript = (budget: number) => sessionReferenceTranscript(transcript.messages, budget);
      return {
        ...fitTranscript(maxChars), fitTranscript,
        path: file, cwd: header.cwd, modified: statSync(file).mtime.toISOString(),
      };
    } catch {
      return null;
    }
  });
}

type EventListener = (event: AgentEvent) => void;

type PendingUiResponse = {
  resolve: (response: ExtensionUiResponse) => void;
  cancel: () => void;
};

type CustomUiComponent = {
  render: (width: number) => string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
  invalidate?: () => void;
};

type ExtensionWidgetComponent = {
  render: (width: number) => unknown;
  dispose?: () => void;
};

type ExtensionWidgetFactory = (tui: HeadlessCustomUiTui, theme: Theme) => unknown;

type ActiveExtensionWidget = {
  key: string;
  component: ExtensionWidgetComponent;
  placement: "aboveEditor" | "belowEditor";
  title?: string;
  generation: number;
  clearEmitted: boolean;
  rendered: boolean;
};

type ActiveCustomUi = {
  component: CustomUiComponent;
  width: number;
  resolve: (value: unknown) => void;
  settled: boolean;
};

type ExtensionUiRequestBody = Record<string, unknown> & {
  method: ExtensionUiRequest["method"];
  timeout?: number;
  expiresAt?: number;
};

type ExtensionCommandContextActionsLike = {
  waitForIdle: () => Promise<void>;
  newSession: () => Promise<{ cancelled: boolean }>;
  fork: () => Promise<{ cancelled: boolean }>;
  navigateTree: (targetId: string, options?: { summarize?: boolean }) => Promise<{ cancelled: boolean }>;
  switchSession: () => Promise<{ cancelled: boolean }>;
  reload: () => Promise<void>;
};

type ExtensionBindingOptions = {
  forceEmptySystemPrompt?: boolean;
};

const RUNNING_STATE_EVENT_TYPES = new Set([
  "agent_start",
  "agent_end",
  "agent_settled",
  "auto_compaction_start",
  "auto_compaction_end",
  "compaction_start",
  "compaction_end",
]);

const IDLE_RESET_EVENT_TYPES = new Set([
  "agent_end",
  "agent_settled",
  "auto_compaction_end",
  "compaction_end",
]);

const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * An MCP child that ignores its transport close, or an extension that never
 * settles, must not keep a wrapper (and its child processes) resident forever.
 * Session teardown proceeds after this deadline.
 */
function resolveShutdownTimeoutMs(raw = process.env.PI_WEB_SESSION_SHUTDOWN_TIMEOUT_MS): number {
  const parsed = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(parsed) && parsed >= 0 ? parsed : 5_000;
}
const SESSION_SHUTDOWN_TIMEOUT_MS = resolveShutdownTimeoutMs();
const DEBUG_SESSIONS = process.env.PI_WEB_DEBUG_SESSIONS === "1";
/**
 * Register MCP servers on demand (tool_search / `/mcp-connect`) instead of
 * connecting every enabled server at session start. `PI_WEB_MCP_LAZY=0` restores
 * the eager behavior for rollback.
 */
const MCP_LAZY = process.env.PI_WEB_MCP_LAZY !== "0";

function debugSession(message: string, detail: Record<string, unknown> = {}): void {
  if (!DEBUG_SESSIONS) return;
  console.log(`[pi-web] ${message}`, JSON.stringify(detail));
}

type SettleOutcome = { status: "settled"; error?: unknown } | { status: "timeout" };

/** Resolve after `ms` or when `work` settles, whichever comes first. */
function settleWithin(work: Promise<unknown>, ms: number): Promise<SettleOutcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ status: "timeout" }), ms);
    void work.then(
      () => { clearTimeout(timer); resolve({ status: "settled" }); },
      (error) => { clearTimeout(timer); resolve({ status: "settled", error }); },
    );
  });
}
/** Grace period for flushing running turns once SIGTERM arrives. */
const SHUTDOWN_EXIT_GRACE_MS = 3_000;

export function resolveSessionIdleTimeoutMs(
  rawValue: string | undefined = process.env.PI_WEB_IDLE_TIMEOUT_MS,
): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_IDLE_TIMEOUT_MS "${rawValue}", falling back to 10 minutes`);
  }
  return DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

const SESSION_IDLE_TIMEOUT_MS = resolveSessionIdleTimeoutMs();
/**
 * Warm-wrapper bound. `PI_WEB_IDLE_TIMEOUT_MS=0` turns off time-based eviction so
 * switching stays instant; this keeps the number of idle wrappers finite anyway.
 * `0` disables the bound.
 */
const MAX_IDLE_SESSIONS = resolveMaxIdleSessions();

export interface RpcSessionStartOptions {
  toolNames?: string[];
  initialModel?: { provider: string; modelId: string };
  thinkingLevel?: ThinkingLevel;
}

const CODING_TOOL_NAMES = CODING_BUILTIN_TOOLS;

// Extensions require a complete Theme, while the web UI applies its own styling.
class PlainTextTheme extends Theme {
  constructor() {
    // ponytail: Theme 0.86 still falls back missing keys; add keys if ctor grows
    super(
      { muted: "", text: "", thinkingXhigh: "", searchMatchText: "" } as ConstructorParameters<typeof Theme>[0],
      { selectedBg: "" } as ConstructorParameters<typeof Theme>[1],
      "truecolor",
    );
  }

  override fg(...[, text]: Parameters<Theme["fg"]>): string { return text; }
  override bg(...[, text]: Parameters<Theme["bg"]>): string { return text; }
  override bold(text: string): string { return text; }
  override italic(text: string): string { return text; }
  override underline(text: string): string { return text; }
  override inverse(text: string): string { return text; }
  override strikethrough(text: string): string { return text; }
  override getFgAnsi(): string { return ""; }
  override getBgAnsi(): string { return ""; }
  override getThinkingBorderColor(): (text: string) => string {
    return (text) => text;
  }
  override getBashModeBorderColor(): (text: string) => string { return (text) => text; }
}

const PLAIN_TEXT_THEME = new PlainTextTheme();
const CUSTOM_UI_KEYBINDINGS = new TuiKeybindingsManager(TUI_KEYBINDINGS);

function withExtensionTools(
  session: AgentSessionLike,
  toolNames: string[],
  suspendedModelOnlyTools: ReadonlySet<string> = new Set(),
): string[] {
  if (toolNames.length === 0) return [];

  const codingToolNames = new Set(CODING_TOOL_NAMES);
  const active = new Set(session.getActiveToolNames());
  const extensionToolNames = session
    .getAllTools()
    .filter((tool) => !codingToolNames.has(tool.name))
    .filter((tool) => {
      const exposure = tool.exposure ?? "direct";
      // Preserve helpers activated by settings/MCP, including those suspended by None.
      if (exposure === "model-only") return active.has(tool.name) || suspendedModelOnlyTools.has(tool.name);
      return exposure === "direct";
    })
    .map((tool) => tool.name);

  return [...new Set([...toolNames, ...extensionToolNames])];
}

// CLI loads these itself. SDK sessions only get them when the factories are passed in,
// and `-builtin:<name>` still disables one. OAuth stays in chat: a browser on this host
// is not the user's.
interface BuiltinExtensionOptions {
  /** Whether this session can call tools that are not declared to the model. */
  canReachIndirectMcp: () => boolean;
  /** The servers this session may connect, already reachability-filtered. */
  loadMcpServers: () => LazyMcpServer[];
  /** How the MCP extension loads its config (emptied while lazy). */
  loadMcpConfig: () => Awaited<ReturnType<typeof loadMcpConfigForSession>>;
  /** Receives the lazy controls so `mcp_connect` can drive them. */
  onMcpControls: (controls: LazyMcpControls) => void;
}

function piWebBuiltinExtensions(options: BuiltinExtensionOptions) {
  const lazyRegistrar = MCP_LAZY
    ? [{
        name: "mcp-lazy",
        // Registered before the MCP extension so its `tool_call` handler runs
        // first: the servers exist by the time `tool_search` waits for them.
        factory: createLazyMcpRegistrar({
          loadServers: options.loadMcpServers,
          isReachable: () => true,
          onControls: options.onMcpControls,
        }),
        replaceable: true,
        builtin: true,
      }]
    : [];
  return [
    ...lazyRegistrar,
    { name: "codemode", factory: createCodemodeExtension(), replaceable: true, builtin: true },
    { name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true },
    {
      name: "mcp",
      // The SDK connects every enabled server at session start. Lazy mode starts
      // with none and registers them on `tool_search` or `/mcp-connect`; eager
      // mode still drops the servers this session can never call (hidden, or
      // indirect-only without codemode / tool_search).
      factory: createMcpExtension({
        openUrl: () => {},
        loadConfig: () => {
          const loaded = options.loadMcpConfig();
          if (MCP_LAZY) return { ...loaded, servers: [] };
          return {
            ...loaded,
            servers: filterReachableMcpServers(loaded.servers, {
              canReachIndirect: options.canReachIndirectMcp(),
            }),
          };
        },
      }),
      replaceable: true,
      builtin: true,
    },
  ];
}

// ============================================================================
// AgentSessionWrapper
// Wraps AgentSession with the same interface the rest of the app expects
// ============================================================================

export class AgentSessionWrapper {
  private listeners: EventListener[] = [];
  private pendingUiResponses = new Map<string, PendingUiResponse>();
  private pendingUiRequests = new Map<string, AgentEvent>();
  private activeToolEvents = new Map<string, AgentEvent>();
  private activeCustomUis = new Map<string, ActiveCustomUi>();
  private extensionStatuses = new Map<string, string>();
  private extensionWidgets = new Map<string, ExtensionWidgetItem>();
  private activeExtensionWidgets = new Map<string, ActiveExtensionWidget>();
  private extensionWidgetGenerations = new Map<string, number>();
  private extensionWidgetsResetting = false;
  private pendingPromptCount = 0;
  private promptAdmissionTail: Promise<void> = Promise.resolve();
  private extensionsBound = false;
  private extensionBindingPromise: Promise<void> | null = null;
  private extensionBindingError: unknown = null;
  private forceEmptySystemPrompt = false;
  private suspendedModelOnlyTools = new Set<string>();
  private exactSystemPrompt: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private onDestroyCallback: (() => void) | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private sessionShutdownEmitted = false;
  private unregistered = false;
  private forceShutdownOnIdle = false;
  private sessionLeaseExpiresAt = 0;
  /** Touched by commands, lease renewals, and session start; drives the LRU cap. */
  private lastUsedAt = Date.now();
  /**
   * Whether this session can call tools that are not declared to the model.
   * MCP servers were filtered on it at session start; enabling codemode or
   * tool_search later re-binds extensions so they connect.
   */
  mcpIndirectGate: { indirectReachable: boolean } | null = null;
  /** Lazy MCP controls; null until the registrar extension binds. */
  mcpControls: { current: LazyMcpControls | null } | null = null;
  private _alive = true;
  private liveSubagentSessionIds: string[] = [];
  private uiPromptDepth = 0;

  constructor(
    public readonly inner: AgentSessionLike,
    private readonly systemPromptOverride: SystemPromptOverride = createSystemPromptOverride(),
  ) {}

  getLiveSubagentSessionIds(): string[] {
    return this.liveSubagentSessionIds;
  }

  setLiveSubagentSessionIds(ids: string[]): boolean {
    const next = [...new Set(ids)].sort();
    const previous = this.liveSubagentSessionIds;
    if (previous.length === next.length && previous.every((id, index) => id === next[index])) return false;
    this.liveSubagentSessionIds = next;
    return true;
  }

  get sessionId(): string {
    return this.inner.sessionId;
  }

  get sessionFile(): string {
    return this.inner.sessionFile ?? "";
  }

  get cwd(): string {
    return this.inner.sessionManager.getCwd();
  }

  get streamingMessage() {
    return this.inner.agent.state?.streamingMessage;
  }

  get isStreaming(): boolean {
    return this.inner.isStreaming;
  }

  isAlive(): boolean {
    return this._alive;
  }

  isRunning(): boolean {
    return this._alive && (this.pendingPromptCount > 0 || this.inner.isStreaming || this.inner.isCompacting || this.inner.isBashRunning);
  }

  /**
   * Prompt commands between admission and agent_start. The subagent notification
   * coordinator treats any in-flight prompt as "parent busy": sending during
   * preflight would corrupt the run the SDK is about to start.
   */
  getPromptInFlight(): number {
    return this.pendingPromptCount;
  }

  start(): void {
    this.unsubscribe = this.inner.subscribe((event: AgentEvent) => {
      if (event.type === "agent_end") {
        invalidateSessionListCache();
      }
      if (IDLE_RESET_EVENT_TYPES.has(event.type)) this.resetIdleTimer();
      this.emit(event);
      this.trackActiveToolEvent(event);
      if (RUNNING_STATE_EVENT_TYPES.has(event.type)) notifyRunningChange();
    });
    this.lastUsedAt = Date.now();
    this.resetIdleTimer();
    notifyRunningChange();
    debugSession("session started", { sessionId: this.inner.sessionId, idleTimeoutMs: SESSION_IDLE_TIMEOUT_MS });
  }

  setForceEmptySystemPrompt(force: boolean): void {
    this.forceEmptySystemPrompt = force;
    this.syncSystemPromptOverride();
  }

  setExactSystemPrompt(prompt: string): void {
    this.exactSystemPrompt = prompt;
    this.syncSystemPromptOverride();
  }

  beginExtensionBinding(options: ExtensionBindingOptions = {}): void {
    void this.ensureExtensionsBound(options).catch((err) => {
      console.error("[pi-web] failed to dispatch session_start to extensions:", err instanceof Error ? err.message : err);
    });
  }

  async waitUntilReady(): Promise<void> {
    await this.waitForExtensionsBound();
  }

  private ensureExtensionsBound(options: ExtensionBindingOptions = {}): Promise<void> {
    if (options.forceEmptySystemPrompt) this.forceEmptySystemPrompt = true;
    if (this.extensionsBound) {
      this.syncSystemPromptOverride();
      return Promise.resolve();
    }
    if (this.extensionBindingPromise) return this.extensionBindingPromise;

    this.extensionBindingError = null;
    this.extensionBindingPromise = (async () => {
      if (!this._alive) return;
      const uiContext = this.createExtensionUiContext();
      if (typeof this.inner.bindExtensions === "function") {
        const bindExtensions = this.inner.bindExtensions as (bindings: {
          uiContext?: ExtensionUiContextLike;
          mode?: "rpc";
          commandContextActions?: ExtensionCommandContextActionsLike;
          shutdownHandler?: () => void;
          onError?: (error: { extensionPath: string; event: string; error: string }) => void;
        }) => Promise<void>;
        await bindExtensions.call(this.inner, {
          uiContext,
          mode: "rpc",
          commandContextActions: this.createExtensionCommandContextActions(),
          shutdownHandler: () => this.emit({
            type: "extension_ui_request",
            id: randomUUID(),
            method: "notify",
            notifyType: "warning",
            message: "Extension requested shutdown, but shutdown is not supported in Pi Web.",
          } as ExtensionUiRequest as AgentEvent),
          onError: (error) => this.emit({
            type: "extension_error",
            extensionPath: error.extensionPath,
            event: error.event,
            error: error.error,
          }),
        });
      } else {
        this.inner.extensionRunner.setUIContext?.(uiContext, "rpc");
      }
      this.extensionsBound = true;
      this.syncSystemPromptOverride();
      console.log(`[pi-web] session_start dispatched to extensions for session ${this.inner.sessionId}`);
    })().catch((err) => {
      this.extensionBindingError = err;
      throw err;
    });

    return this.extensionBindingPromise;
  }

  private async waitForExtensionsBound(): Promise<void> {
    try {
      if (this.extensionBindingPromise) await this.extensionBindingPromise;
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (this.extensionBindingError) {
      throw this.extensionBindingError instanceof Error
        ? this.extensionBindingError
        : new Error(String(this.extensionBindingError));
    }
  }

  private shouldWaitForExtensions(type: string): boolean {
    return type === "prompt" || type === "steer" || type === "follow_up"
      || type === "get_commands"
      || type === "queue_remove" || type === "queue_edit"
      || type === "queue_steer_item" || type === "queue_steer_all";
  }

  private async withFinalRunningNotification<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      this.resetIdleTimer();
      notifyRunningChange();
    }
  }

  private snapshotQueue(): { steering: string[]; followUp: string[] } {
    return {
      steering: [...this.inner.getSteeringMessages()],
      followUp: [...this.inner.getFollowUpMessages()],
    };
  }

  /**
   * Re-queue every item through pi's queue APIs, best effort. Used to restore
   * the queue after a failed mutation and to re-add the items that survive one.
   * Order is preserved per kind; steering is re-queued before follow-ups so
   * the loop keeps draining steering first.
   */
  private async requeueAll(steering: string[], followUp: string[]): Promise<void> {
    for (const text of steering) await this.inner.steer(text);
    for (const text of followUp) await this.inner.followUp(text);
  }

  /**
   * Single-item queue mutation. pi exposes no per-item dequeue, so the queue
   * is rebuilt: clear everything, deliver/edit the targeted item, re-queue the
   * rest. A target that already left the queue (the agent loop claimed it
   * mid-flight) converges silently — the snapshot just gets rebuilt as-is.
   * A failed rebuild restores the original items before rethrowing.
   *
   * `steer` re-queues the target via AgentSession.steer() so it joins the
   * current turn (after this assistant+tools, before the next LLM call).
   * Do not abort — that would throw away in-flight work (not DSH/Codex 引导).
   */
  private async mutateQueue(
    kind: "steering" | "followUp",
    targetText: string,
    op: "remove" | "edit" | "steer",
    replacement?: string,
  ): Promise<{ steering: string[]; followUp: string[] }> {
    let trimmedReplacement = "";
    if (op === "edit") {
      if (typeof replacement !== "string") {
        throw new Error("Missing replacement text for queue edit");
      }
      trimmedReplacement = replacement.trim();
      if (!trimmedReplacement) {
        throw new Error("Replacement text cannot be empty");
      }
    }

    const { steering, followUp } = this.inner.clearQueue();
    const targetList = kind === "steering" ? steering : followUp;
    const targetIndex = targetList.indexOf(targetText);
    const target = targetIndex === -1 ? null : targetList[targetIndex];
    const survivors: string[] = [];
    for (let i = 0; i < targetList.length; i += 1) {
      if (i !== targetIndex) survivors.push(targetList[i]);
    }
    const otherList = kind === "steering" ? followUp : steering;

    try {
      if (op === "steer" && target !== null) {
        await this.inner.steer(target);
      } else if (op === "edit" && target !== null) {
        const queueEdited = kind === "steering"
          ? () => this.inner.steer(trimmedReplacement)
          : () => this.inner.followUp(trimmedReplacement);
        await queueEdited();
      }
      await this.requeueAll(
        kind === "steering" ? survivors : otherList,
        kind === "followUp" ? survivors : otherList,
      );
    } catch (error) {
      try {
        await this.requeueAll(steering, followUp);
      } catch {
        // The restore itself failed; the original queue is irrecoverable.
      }
      throw error;
    }
    return this.snapshotQueue();
  }

  /**
   * Queue-wide interject (empty-draft Cmd/Ctrl+Enter): steer every still-pending
   * queued message into the current run, FIFO per kind, mirroring the dock's
   * per-row steer operation. A failure mid-way re-queues the items that were
   * not yet delivered; the already-delivered ones keep their message_start path.
   */
  private async steerAllQueued(): Promise<{ steering: string[]; followUp: string[] }> {
    const { steering, followUp } = this.inner.clearQueue();
    const delivered: string[] = [];
    try {
      for (const text of steering) {
        await this.inner.steer(text);
        delivered.push(text);
      }
      for (const text of followUp) {
        await this.inner.steer(text);
        delivered.push(text);
      }
    } catch (error) {
      const remaining = {
        steering: steering.filter((text) => !delivered.includes(text)),
        followUp: followUp.filter((text) => !delivered.includes(text)),
      };
      try {
        await this.requeueAll(remaining.steering, remaining.followUp);
      } catch {
        // The restore itself failed; already-steered items stay delivered.
      }
      throw error;
    }
    return this.snapshotQueue();
  }


  private syncSystemPromptOverride(): void {
    // An exact prompt (a subagent profile's snapshot) outranks the empty-prompt rule.
    this.systemPromptOverride.forced = this.exactSystemPrompt
      ?? (this.forceEmptySystemPrompt ? "" : null);
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error(
          `[pi-web] failed to deliver ${event.type} event:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  }

  private trackActiveToolEvent(event: AgentEvent): void {
    const id = event.toolCallId;
    if (typeof id !== "string") return;
    if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
      this.activeToolEvents.set(id, event);
      return;
    }
    if (event.type === "tool_execution_end") this.activeToolEvents.delete(id);
  }

  private async acquirePromptAdmission(): Promise<() => void> {
    const previous = this.promptAdmissionTail;
    let release!: () => void;
    this.promptAdmissionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    return release;
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!this._alive) return;
    if (SESSION_IDLE_TIMEOUT_MS === 0) return;
    if (!this.isRunning()) this.forceShutdownOnIdle = false;
    this.idleTimer = setTimeout(() => {
      if (this.hasActiveSessionLease()) {
        debugSession("idle deferred: active lease", { sessionId: this.inner.sessionId });
        this.resetIdleTimer();
        return;
      }
      if (this.isRunning() && !this.forceShutdownOnIdle) {
        debugSession("idle deferred: still running", { sessionId: this.inner.sessionId });
        this.resetIdleTimer();
        return;
      }
      debugSession("idle eviction", { sessionId: this.inner.sessionId, running: this.isRunning() });
      void this.shutdown().catch((error) => {
        console.error("[pi-web] failed to shut down idle session:", error instanceof Error ? error.message : error);
      });
    }, SESSION_IDLE_TIMEOUT_MS);
  }

  setSessionLease(expiresAt = leaseExpiresAt()): void {
    this.sessionLeaseExpiresAt = expiresAt;
    this.lastUsedAt = Date.now();
  }

  touch(): void {
    this.lastUsedAt = Date.now();
  }

  get idleSince(): number {
    return this.lastUsedAt;
  }

  isShuttingDown(): boolean {
    return this.shutdownPromise !== null;
  }

  hasActiveSessionLease(now = Date.now()): boolean {
    return isSessionLeaseActive(this.sessionLeaseExpiresAt, now);
  }

  private isReadonlyStatusCommand(type: string): boolean {
    return type === "get_state"
      || type === "get_session_stats"
      || type === "get_last_assistant_text";
  }

  private persistBashOnlySession(): void {
    const manager = this.inner.sessionManager;
    const sessionFile = manager.getSessionFile();
    if (!sessionFile || existsSync(sessionFile)) return;

    const header = manager.getHeader();
    if (!header) return;

    const content = [header, ...manager.getEntries()]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n";
    writeFileSync(sessionFile, content, { encoding: "utf8", flag: "wx" });

    // Pi normally delays the first flush until an assistant message exists.
    // A leading shell command has no assistant message, so mark this SDK
    // manager as flushed after writing its own generated entries.
    (manager as unknown as { flushed: boolean }).flushed = true;
    cacheSessionPath(this.inner.sessionId, sessionFile);
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.push(listener);
    for (const event of this.pendingUiRequests.values()) listener(event);
    for (const event of this.activeToolEvents.values()) listener(event);
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i !== -1) this.listeners.splice(i, 1);
    };
  }

  onDestroy(cb: () => void): void {
    this.onDestroyCallback = cb;
  }

  async send(command: Record<string, unknown>): Promise<unknown> {
    const type = command.type as string;
    if (this.shutdownPromise) {
      // The wrapper is being torn down (idle timeout, delete, fork). Mutating
      // commands would start work that the imminent dispose() would abort;
      // refuse them so the caller falls back to a fresh wrapper.
      if (!this.isReadonlyStatusCommand(type)) {
        throw new Error("Session is shutting down");
      }
    }
    this.touch();
    // Status reconciliation must not postpone forced cleanup after Stop.
    if (!this.isReadonlyStatusCommand(type)) this.resetIdleTimer();
    if (this.shouldWaitForExtensions(type)) await this.waitForExtensionsBound();

    if (type === "prompt" || type === "steer" || type === "follow_up") {
      const imageError = validateAgentImages(command.images);
      if (imageError) throw new Error(imageError);
    }

    switch (type) {
      case "prompt": {
        // Serialize only admission. Once the preceding prompt has either
        // passed or failed preflight, the SDK can atomically decide whether
        // this submission starts a run or joins its streaming queue.
        const releaseAdmission = await this.acquirePromptAdmission();
        try {
          if (this.inner.isBashRunning) {
            throw new Error("Cannot send a prompt while a shell command is running");
          }
          const message = await expandReferencedMessage(command.message as string);
          const promptImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
          const streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
          let preflightAccepted = false;
          let preflightSettled = false;
          let promptSettled = false;
          let acceptPreflight!: () => void;
          let rejectPreflight!: (error: unknown) => void;
          const preflight = new Promise<void>((resolve, reject) => {
            acceptPreflight = () => {
              preflightAccepted = true;
              if (preflightSettled) return;
              preflightSettled = true;
              resolve();
            };
            rejectPreflight = (error) => {
              if (preflightSettled) return;
              preflightSettled = true;
              reject(error);
            };
          });
          const finishPrompt = () => {
            if (promptSettled) return;
            promptSettled = true;
            this.pendingPromptCount = Math.max(0, this.pendingPromptCount - 1);
            this.resetIdleTimer();
            notifyRunningChange();
          };

          this.pendingPromptCount += 1;
          notifyRunningChange();
          let prompt: Promise<void>;
          try {
            prompt = this.inner.prompt(message, {
              ...(promptImages?.length ? { images: promptImages } : {}),
              ...(streamingBehavior ? { streamingBehavior } : {}),
              source: "rpc",
              // Match pi's RPC contract: acknowledge only after synchronous prompt
              // validation and extension preflight have accepted the submission.
              preflightResult: (success) => {
                if (success) acceptPreflight();
              },
            });
          } catch (error) {
            finishPrompt();
            throw error;
          }

          void prompt.then(() => {
            // Compatibility fallback if a future SDK resolves without invoking
            // the internal callback. This waits for the run, but never acks early.
            acceptPreflight();
            finishPrompt();
            if (!streamingBehavior) this.emit({ type: "prompt_done" });
          }, (error) => {
            rejectPreflight(error);
            finishPrompt();
            invalidateSessionListCache();
            // A preflight rejection is returned by the POST itself. Only an
            // unexpected failure after acceptance needs the asynchronous event.
            if (preflightAccepted) {
              this.emit({
                type: "prompt_error",
                errorMessage: error instanceof Error ? error.message : String(error),
              });
              if (!streamingBehavior) this.emit({ type: "prompt_done" });
            }
          }).catch((error) => {
            console.error(
              "[pi-web] prompt completion handler failed:",
              error instanceof Error ? error.message : error,
            );
          });

          await preflight;
          return null;
        } finally {
          releaseAdmission();
        }
      }

      case "abort":
        this.forceShutdownOnIdle = true;
        try {
          await this.withFinalRunningNotification(() => this.inner.abort());
          return null;
        } finally {
          if (!this.isRunning()) this.forceShutdownOnIdle = false;
        }

      case "get_state": {
        const model = this.inner.model;
        const contextUsage = this.inner.getContextUsage();
        return {
          sessionId: this.inner.sessionId,
          sessionFile: this.inner.sessionFile ?? "",
          isStreaming: this.inner.isStreaming,
          isPromptRunning: this.pendingPromptCount > 0,
          isBashRunning: this.inner.isBashRunning,
          isCompacting: this.inner.isCompacting,
          autoCompactionEnabled: this.inner.autoCompactionEnabled,
          autoRetryEnabled: this.inner.autoRetryEnabled,
          model: model ? { id: model.id, provider: model.provider } : undefined,
          messageCount: 0,
          pendingMessageCount: this.inner.pendingMessageCount,
          queuedMessages: {
            steering: [...this.inner.getSteeringMessages()],
            followUp: [...this.inner.getFollowUpMessages()],
          },
          contextUsage: contextUsage
            ? { percent: contextUsage.percent, contextWindow: contextUsage.contextWindow, tokens: contextUsage.tokens }
            : null,
          systemPrompt: this.inner.agent.state?.systemPrompt ?? "",
          thinkingLevel: this.inner.agent.state?.thinkingLevel ?? "off",
          extensionStatuses: this.getExtensionStatuses(),
          extensionWidgets: this.getExtensionWidgets(),
        };
      }

      case "set_model": {
        const { provider, modelId } = command as { provider: string; modelId: string };
        let model = this.inner.modelRuntime.getModel(provider, modelId);
        if (!model) {
          await this.inner.modelRuntime.refresh({ allowNetwork: false });
          model = this.inner.modelRuntime.getModel(provider, modelId);
        }
        if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
        await this.inner.setModel(model);
        invalidateModelsCache();
        invalidateSessionListCache();
        return { id: model.id, provider: model.provider, thinkingLevel: this.inner.thinkingLevel };
      }

      case "fork": {
        if (this.inner.isBashRunning) {
          throw new Error("Cannot fork while a shell command is running");
        }
        const entryId = command.entryId as string;
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;

        if (!sessionManager.isPersisted()) return { cancelled: true };
        if (!currentSessionFile) throw new Error("Persisted session is missing a session file");

        const entry = sessionManager.getEntry(entryId);
        if (!entry) throw new Error("Invalid entry ID for forking");

        const sessionDir = sessionManager.getSessionDir();
        let newSessionFile: string;

        if (!entry.parentId) {
          // Fork before the first message: create an empty session linked to this one
          const newManager = SessionManager.create(sessionManager.getCwd(), sessionDir);
          newManager.newSession({ parentSession: currentSessionFile });
          newSessionFile = newManager.getSessionFile() as string;
        } else {
          // Fork after some history: copy path up to (but not including) the fork point
          const sourceManager = SessionManager.open(currentSessionFile, sessionDir);
          const forkedPath = sourceManager.createBranchedSession(entry.parentId);
          if (!forkedPath) throw new Error("Failed to create forked session");
          newSessionFile = forkedPath;
        }

        const newSessionId = SessionManager.open(newSessionFile, sessionDir).getSessionId();
        cacheSessionPath(newSessionId, newSessionFile);
        invalidateSessionListCache();
        await this.shutdown();
        return { cancelled: false, newSessionId };
      }

      case "fork_branch": {
        if (this.isRunning()) {
          throw new Error("Cannot fork while the session is running");
        }
        const entryId = command.entryId as string;
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;
        if (!sessionManager.isPersisted()) return { cancelled: true };
        if (!currentSessionFile) throw new Error("Persisted session is missing a session file");
        if (!sessionManager.getEntry(entryId)) throw new Error("Invalid entry ID for forking");

        const sessionDir = sessionManager.getSessionDir();
        const sourceManager = SessionManager.open(currentSessionFile, sessionDir);
        const forkedPath = sourceManager.createBranchedSession(entryId);
        if (!forkedPath) throw new Error("Failed to create forked session");

        const newSessionId = SessionManager.open(forkedPath, sessionDir).getSessionId();
        cacheSessionPath(newSessionId, forkedPath);
        invalidateSessionListCache();
        return { cancelled: false, newSessionId };
      }

      case "navigate_tree": {
        if (this.inner.isBashRunning) {
          throw new Error("Cannot navigate while a shell command is running");
        }
        const result = await this.inner.navigateTree(command.targetId as string, {});
        // Navigation changes the leaf, but the live model/thinking settings
        // remain in effect. Report what the next prompt will actually use.
        const model = this.inner.model;
        return {
          cancelled: result.cancelled,
          thinkingLevel: this.inner.agent.state?.thinkingLevel ?? "off",
          model: model ? { provider: model.provider, modelId: model.id } : null,
        };
      }

      case "set_thinking_level": {
        const level = command.level as string;
        // The pi runtime keeps this private; rpc-manager re-reads the registry so a
        // just-changed model's thinking support is visible before setThinkingLevel clamps.
        (this.inner as { _refreshCurrentModelFromRegistry?: () => void })._refreshCurrentModelFromRegistry?.();
        this.inner.setThinkingLevel(level);
        // setThinkingLevel clamps xhigh→high for models where supportsXhigh()===false.
        // If the model has DeepSeek thinking compat (reasoningEffortMap maps xhigh→max),
        // force the state back so the compat layer can use it correctly.
        if (level === "xhigh" && (this.inner.model as { compat?: { thinkingFormat?: string } } | null)?.compat?.thinkingFormat === "deepseek" && this.inner.agent?.state) {
          this.inner.agent.state.thinkingLevel = "xhigh";
        }
        invalidateSessionListCache();
        return { level: this.inner.thinkingLevel };
      }

      case "compact": {
        try {
          return await this.withFinalRunningNotification(() =>
            this.inner.compact(command.customInstructions as string | undefined)
          );
        } finally {
          invalidateSessionListCache();
        }
      }

      case "set_session_name": {
        const name = (command.name as string | undefined)?.trim();
        if (!name) throw new Error("Session name cannot be empty");
        this.inner.setSessionName(name);
        invalidateSessionListCache();
        return null;
      }

      case "get_session_stats": {
        return {
          ...this.inner.getSessionStats(),
          sessionName: this.inner.sessionManager.getSessionName(),
        };
      }

      case "get_last_assistant_text": {
        return { text: this.inner.getLastAssistantText() ?? "" };
      }

      case "set_auto_compaction": {
        this.inner.setAutoCompactionEnabled(command.enabled as boolean);
        return null;
      }

      case "clear_queue": {
        // Full clear only: pi has no single-item dequeue, and clear+requeue
        // races against the agent loop pulling messages mid-flight.
        return this.inner.clearQueue();
      }

      case "queue_remove":
      case "queue_edit":
      case "queue_steer_item": {
        const kind = command.kind as "steering" | "followUp";
        const text = command.text as string;
        const replacement = command.replacement as string | undefined;
        const op = type === "queue_remove" ? "remove" : type === "queue_edit" ? "edit" : "steer";
        return this.mutateQueue(kind, text, op, replacement);
      }

      case "queue_steer_all": {
        return this.steerAllQueued();
      }

      case "steer": {
        const steerImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        await this.inner.steer(await expandReferencedMessage(command.message as string), steerImages?.length ? steerImages : undefined);
        return null;
      }

      case "follow_up": {
        const followImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        await this.inner.followUp(await expandReferencedMessage(command.message as string), followImages?.length ? followImages : undefined);
        return null;
      }

      case "get_tools": {
        const all: ToolInfo[] = this.inner.getAllTools();
        const active = new Set<string>(this.inner.getActiveToolNames());
        return all.map((t) => ({
          name: t.name,
          description: t.description,
          active: active.has(t.name),
        }));
      }

      case "get_commands": {
        const commands: SlashCommandInfo[] = [];
        for (const registered of this.inner.extensionRunner.getRegisteredCommands()) {
          commands.push({
            name: registered.invocationName,
            description: registered.description,
            source: "extension",
            sourceInfo: registered.sourceInfo,
          });
        }
        for (const template of this.inner.promptTemplates) {
          commands.push({
            name: template.name,
            description: template.description,
            source: "prompt",
            sourceInfo: template.sourceInfo,
          });
        }
        for (const skill of this.inner.resourceLoader.getSkills().skills) {
          commands.push({
            name: `skill:${skill.name}`,
            description: skill.description,
            source: "skill",
            sourceInfo: skill.sourceInfo,
          });
        }
        return { commands };
      }

      case "mcp_connect": {
        const controls = this.mcpControls?.current;
        if (!controls) throw new Error("MCP is not available in this session");
        const requested = typeof command.server === "string" && command.server.trim() ? command.server.trim() : undefined;
        const connected = await controls.connect(requested ? [requested] : undefined);
        console.log(
          `[pi-web] mcp_connect${requested ? ` server=${requested}` : ""} -> ${connected.join(", ") || "(none)"}`,
        );
        return { connected, requested: requested ?? null };
      }

      case "set_tools": {
        const toolNames = command.toolNames as string[];
        if (toolNames.length === 0) {
          const active = new Set(this.inner.getActiveToolNames());
          for (const tool of this.inner.getAllTools()) {
            if (tool.exposure === "model-only" && active.has(tool.name)) {
              this.suspendedModelOnlyTools.add(tool.name);
            }
          }
        }
        this.setForceEmptySystemPrompt(toolNames.length === 0);
        this.inner.setActiveToolsByName(withExtensionTools(this.inner, toolNames, this.suspendedModelOnlyTools));
        if (toolNames.length > 0) this.suspendedModelOnlyTools.clear();
        this.syncSystemPromptOverride();
        // Servers this session could not reach were filtered out at session start.
        // Enabling codemode or tool_search now requires a re-bind to connect them.
        const gate = this.mcpIndirectGate;
        if (gate) {
          const next = canReachIndirectMcpTools(toolNames);
          const was = gate.indirectReachable;
          gate.indirectReachable = next;
          if (!was && next) {
            try {
              await this.inner.reload();
              debugSession("mcp reachability enabled; extensions rebound", { sessionId: this.inner.sessionId });
            } catch (error) {
              console.warn(
                "[pi-web] could not re-bind extensions after enabling indirect tools:",
                error instanceof Error ? error.message : error,
              );
            }
          }
        }
        return null;
      }

      // Run an extension-registered slash command handler directly (no prompt
      // round-trip, no model). Used by widget buttons: e.g. rpiv-todo's
      // /todos-toggle, which Pi Web cannot trigger via keyboard shortcuts.
      case "run_command": {
        const name = command.name as string;
        const args = (command.args as string | undefined) ?? "";
        const runner = this.inner.extensionRunner;
        const registered = runner.getCommand?.(name);
        if (!registered) {
          throw new Error(`Unknown extension command: /${name}`);
        }
        await registered.handler(args, runner.createCommandContext?.() ?? {});
        return null;
      }

      case "reload": {
        await this.waitForExtensionsBound();
        this.extensionStatuses.clear();
        this.resetExtensionWidgetsForReload();
        this.syncProjectTrust();
        await this.inner.reload();
        if (typeof this.inner.bindExtensions !== "function") {
          this.inner.extensionRunner.setUIContext?.(this.createExtensionUiContext(), "rpc");
        }
        this.syncSystemPromptOverride();
        invalidateModelsCache();
        return { success: true };
      }

      case "abort_compaction": {
        this.inner.abortCompaction();
        return null;
      }

      case "extension_ui_response": {
        this.resolveExtensionUiResponse(command as ExtensionUiResponse);
        return null;
      }

      case "extension_ui_input": {
        this.handleExtensionUiInput(command.id as string, command.data as string);
        return null;
      }

      case "set_auto_retry": {
        this.inner.setAutoRetryEnabled(command.enabled as boolean);
        return null;
      }

      case "bash": {
        if (this.pendingPromptCount > 0 || this.inner.isStreaming || this.inner.isCompacting || this.inner.isBashRunning) {
          throw new Error("Cannot run a shell command while the session is busy");
        }
        const execution = this.inner.executeBash(
          command.command as string,
          undefined,
          {
            excludeFromContext: command.excludeFromContext as boolean | undefined,
            operations: createProjectCommandBashOperations({
              shellPath: this.inner.settingsManager.getShellPath(),
            }),
          },
        );
        notifyRunningChange();
        try {
          const result = await execution;
          this.persistBashOnlySession();
          return result;
        } finally {
          this.resetIdleTimer();
          invalidateSessionListCache();
          notifyRunningChange();
        }
      }

      case "abort_bash": {
        this.forceShutdownOnIdle = true;
        this.inner.abortBash();
        return null;
      }

      default:
        throw new Error(`Unsupported command: ${type}`);
    }
  }

  destroy(): void {
    if (!this._alive) return;
    this._alive = false;
    // Unregister before the async teardown: a hanging extension (`session_shutdown`
    // never settles, e.g. an MCP child ignoring its close) must not leave the
    // wrapper — and its child processes — reachable under this session id.
    this.unregister();
    // Queued subagent completion notifications target this wrapper; the results
    // stay readable via get_subagent_result, but nothing may flush into a
    // session that is going away.
    clearSubagentNotificationsForParent(this.sessionId);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.inner.isBashRunning) this.inner.abortBash();
    this.unsubscribe?.();
    // Best-effort: a direct destroy cannot await, so the pending append queue
    // is flushed in the background and an incomplete tail is tolerated.
    for (const pending of this.pendingUiResponses.values()) pending.cancel();
    for (const id of Array.from(this.activeCustomUis.keys())) this.closeCustomUi(id, undefined);
    this.pendingUiResponses.clear();
    this.pendingUiRequests.clear();
    this.activeToolEvents.clear();
    this.clearExtensionWidgets(false);

    let disposed = false;
    const finishDispose = () => {
      if (disposed) return;
      disposed = true;
      try {
        this.inner.dispose();
      } finally {
        try {
          this.unregister();
        } finally {
          notifyRunningChange();
        }
      }
    };

    // Always emit session_shutdown before dispose, even when callers skip
    // shutdown() (process exit, direct destroy). Await when possible so
    // extension children (MCP bridges, Dreamer, historian) can reap first.
    if (this.sessionShutdownEmitted) {
      finishDispose();
      return;
    }

    this.sessionShutdownEmitted = true;
    const emit = this.inner.extensionRunner?.emit;
    if (typeof emit !== "function") {
      finishDispose();
      return;
    }

    const emission = (async () => emit.call(
      this.inner.extensionRunner,
      { type: "session_shutdown", reason: "quit" },
    ))().catch((error) => {
      console.error(
        "[pi-web] session_shutdown before dispose failed:",
        error instanceof Error ? error.message : error,
      );
    });
    void settleWithin(emission, SESSION_SHUTDOWN_TIMEOUT_MS).then((outcome) => {
      if (outcome.status === "timeout") {
        console.error(
          `[pi-web] session_shutdown did not settle within ${SESSION_SHUTDOWN_TIMEOUT_MS}ms; disposing anyway`,
        );
        debugSession("session_shutdown timeout", { sessionId: this.inner.sessionId });
      }
      finishDispose();
    });
  }

  /** Registry removal, once, whichever teardown path runs first. */
  private unregister(): void {
    if (this.unregistered) return;
    this.unregistered = true;
    try {
      this.onDestroyCallback?.();
    } catch (error) {
      console.error(
        "[pi-web] session unregister failed:",
        error instanceof Error ? error.message : error,
      );
    }
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (!this._alive) return;

    this.shutdownPromise = (async () => {
      const startedAt = Date.now();
      let failure: unknown;
      try {
        const bound = await settleWithin(this.waitForExtensionsBound(), SESSION_SHUTDOWN_TIMEOUT_MS);
        if (bound.status === "timeout") {
          debugSession("extension binding timeout during shutdown", { sessionId: this.inner.sessionId });
        } else if (bound.error) {
          console.error(
            "[pi-web] extension binding failed before session shutdown:",
            bound.error instanceof Error ? bound.error.message : bound.error,
          );
        }
        // Flush any in-flight turn (including tool results) before disposing;
        // dispose() aborts synchronously and would drop unpersisted output.
        // After Stop, abort may already be stuck — skip a second wait so idle
        // teardown can still emit session_shutdown and reap extension children.
        if (this.isRunning() && !this.forceShutdownOnIdle) {
          try {
            await this.inner.abort();
          } catch (error) {
            console.error(
              "[pi-web] failed to abort the running turn during shutdown:",
              error instanceof Error ? error.message : error,
            );
          }
        }
        if (!this.sessionShutdownEmitted) {
          this.sessionShutdownEmitted = true;
          const emission = this.inner.extensionRunner.emit?.({ type: "session_shutdown", reason: "quit" });
          if (emission) {
            const outcome = await settleWithin(Promise.resolve(emission), SESSION_SHUTDOWN_TIMEOUT_MS);
            if (outcome.status === "timeout") {
              console.error(
                `[pi-web] session_shutdown did not settle within ${SESSION_SHUTDOWN_TIMEOUT_MS}ms; disposing anyway`,
              );
            } else if (outcome.error) {
              failure = outcome.error;
            }
          }
        }
      } finally {
        debugSession("session shutdown", { sessionId: this.inner.sessionId, elapsedMs: Date.now() - startedAt });
        this.destroy();
      }
      // Teardown already happened; report the extension failure to the caller as before.
      if (failure !== undefined) throw failure;
    })();
    return this.shutdownPromise;
  }

  private resolveExtensionUiResponse(response: ExtensionUiResponse): void {
    const pending = this.pendingUiResponses.get(response.id);
    if (!pending) return;
    pending.resolve(response);
  }

  private getExtensionStatuses(): Array<{ key: string; text: string }> {
    return Array.from(this.extensionStatuses, ([key, text]) => ({ key, text }));
  }

  private getExtensionWidgets(): ExtensionWidgetItem[] {
    return Array.from(this.extensionWidgets.values());
  }

  private nextExtensionWidgetGeneration(key: string): number {
    const generation = (this.extensionWidgetGenerations.get(key) ?? 0) + 1;
    this.extensionWidgetGenerations.set(key, generation);
    return generation;
  }

  private disposeExtensionWidgetComponent(component: unknown): void {
    if (!component || (typeof component !== "object" && typeof component !== "function")) return;
    const dispose = (component as { dispose?: unknown }).dispose;
    if (typeof dispose !== "function") return;
    try {
      dispose.call(component);
    } catch {
      // Ignore dispose errors from extension widgets.
    }
  }

  private emitExtensionWidgetClear(key: string): void {
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "setWidget",
      widgetKey: key,
      widgetLines: undefined,
      widgetPlacement: undefined,
    } as ExtensionUiRequest as AgentEvent);
  }

  private clearExtensionWidget(key: string, emitClear = true): number {
    const generation = this.nextExtensionWidgetGeneration(key);

    const active = this.activeExtensionWidgets.get(key);
    this.activeExtensionWidgets.delete(key);
    this.extensionWidgets.delete(key);
    if (active) this.disposeExtensionWidgetComponent(active.component);
    if (this.extensionWidgetGenerations.get(key) !== generation) return generation;
    if (emitClear) this.emitExtensionWidgetClear(key);
    return generation;
  }

  private clearExtensionWidgets(emitClear: boolean): void {
    const keys = new Set([
      ...this.extensionWidgets.keys(),
      ...this.activeExtensionWidgets.keys(),
    ]);
    for (const key of keys) this.clearExtensionWidget(key, emitClear);
  }

  private resetExtensionWidgetsForReload(): void {
    this.extensionWidgetsResetting = true;
    try {
      const factoryKeys = [...this.activeExtensionWidgets.keys()];
      for (const key of factoryKeys) this.clearExtensionWidget(key);
      // Keep the existing array-widget reload behavior: snapshots are reset and
      // the next extension session_start repopulates them.
      this.extensionWidgets.clear();
    } finally {
      this.extensionWidgetsResetting = false;
    }
  }

  private emitExtensionWidgetError(key: string, error: unknown): void {
    this.emit({
      type: "extension_error",
      extensionPath: `extension-widget:${key}`,
      event: "setWidget",
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private failExtensionWidget(
    key: string,
    generation: number,
    error: unknown,
    clearEmitted: boolean,
    component?: unknown,
  ): void {
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.disposeExtensionWidgetComponent(component);
      return;
    }

    const active = this.activeExtensionWidgets.get(key);
    let shouldEmitClear = !clearEmitted;
    if (active?.generation === generation) {
      shouldEmitClear = active.rendered || !active.clearEmitted;
      this.activeExtensionWidgets.delete(key);
      this.disposeExtensionWidgetComponent(active.component);
    } else {
      this.disposeExtensionWidgetComponent(component);
    }
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.emitExtensionWidgetError(key, error);
      return;
    }
    this.extensionWidgets.delete(key);
    if (shouldEmitClear) this.emitExtensionWidgetClear(key);
    this.emitExtensionWidgetError(key, error);
  }

  private renderExtensionWidget(active: ActiveExtensionWidget): void {
    if (
      this.activeExtensionWidgets.get(active.key) !== active
      || this.extensionWidgetGenerations.get(active.key) !== active.generation
    ) return;

    let lines: unknown;
    try {
      lines = active.component.render(DEFAULT_CUSTOM_UI_COLUMNS);
    } catch (error) {
      this.failExtensionWidget(active.key, active.generation, error, active.clearEmitted);
      return;
    }
    if (!Array.isArray(lines) || !lines.every((line) => typeof line === "string")) {
      this.failExtensionWidget(
        active.key,
        active.generation,
        new Error("Extension widget render must return string[]"),
        active.clearEmitted,
      );
      return;
    }
    if (
      this.activeExtensionWidgets.get(active.key) !== active
      || this.extensionWidgetGenerations.get(active.key) !== active.generation
    ) return;

    const widgetLines = lines as string[];
    this.extensionWidgets.set(active.key, {
      key: active.key,
      lines: widgetLines,
      placement: active.placement,
      ...(active.title !== undefined ? { title: active.title } : {}),
    });
    active.rendered = true;
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "setWidget",
      widgetKey: active.key,
      widgetLines,
      widgetPlacement: active.placement,
      ...(active.title !== undefined ? { widgetTitle: active.title } : {}),
    } as ExtensionUiRequest as AgentEvent);
  }

  private setExtensionWidgetFactory(
    key: string,
    factory: ExtensionWidgetFactory,
    options?: { placement?: "aboveEditor" | "belowEditor"; title?: string },
  ): void {
    const hadPrevious = this.extensionWidgets.has(key) || this.activeExtensionWidgets.has(key);
    const generation = this.clearExtensionWidget(key, hadPrevious);
    if (this.extensionWidgetGenerations.get(key) !== generation) return;
    const tui = createHeadlessCustomUiTui(() => {
      const active = this.activeExtensionWidgets.get(key);
      if (active?.generation === generation) this.renderExtensionWidget(active);
    }, DEFAULT_CUSTOM_UI_COLUMNS);

    let component: unknown;
    try {
      component = factory(tui, PLAIN_TEXT_THEME);
    } catch (error) {
      this.failExtensionWidget(key, generation, error, hadPrevious);
      return;
    }
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.disposeExtensionWidgetComponent(component);
      return;
    }
    if (
      !component
      || (typeof component !== "object" && typeof component !== "function")
      || typeof (component as { render?: unknown }).render !== "function"
    ) {
      this.failExtensionWidget(
        key,
        generation,
        new Error("Extension widget factory must return a component with render(width)"),
        hadPrevious,
        component,
      );
      return;
    }

    const active: ActiveExtensionWidget = {
      key,
      component: component as ExtensionWidgetComponent,
      placement: options?.placement ?? "aboveEditor",
      ...(options?.title !== undefined ? { title: options.title } : {}),
      generation,
      clearEmitted: hadPrevious,
      rendered: false,
    };
    this.activeExtensionWidgets.set(key, active);
    this.renderExtensionWidget(active);
  }

  private getCustomUiWidth(options: unknown): number {
    if (!options || typeof options !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const overlayOptions = (options as { overlayOptions?: unknown }).overlayOptions;
    const resolved = typeof overlayOptions === "function" ? overlayOptions() : overlayOptions;
    if (!resolved || typeof resolved !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const width = (resolved as { width?: unknown }).width;
    return typeof width === "number" && Number.isFinite(width)
      ? Math.max(40, Math.min(140, Math.round(width)))
      : 92;
  }

  private emitCustomUiRender(id: string, custom: ActiveCustomUi): void {
    let lines: string[];
    try {
      lines = custom.component.render(custom.width);
    } catch (error) {
      lines = [`Extension custom UI render failed: ${error instanceof Error ? error.message : String(error)}`];
    }
    const event = {
      type: "extension_ui_request",
      id,
      method: "custom",
      lines,
    } as ExtensionUiRequest as AgentEvent;
    this.pendingUiRequests.set(id, event);
    this.emit(event);
  }

  private closeCustomUi(id: string, value: unknown): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || custom.settled) return;
    custom.settled = true;
    this.activeCustomUis.delete(id);
    this.pendingUiRequests.delete(id);
    try {
      custom.component.dispose?.();
    } catch {
      // Ignore dispose errors from extension UI components.
    }
    this.emit({
      type: "extension_ui_request",
      id,
      method: "custom",
      lines: [],
      closed: true,
    } as ExtensionUiRequest as AgentEvent);
    custom.resolve(value);
  }

  private handleExtensionUiInput(id: string, data: string): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || typeof data !== "string") return;
    try {
      custom.component.handleInput?.(data);
      if (this.activeCustomUis.has(id)) this.emitCustomUiRender(id, custom);
    } catch (error) {
      this.closeCustomUi(id, undefined);
      this.emit({
        type: "extension_error",
        extensionPath: `custom-ui:${id}`,
        event: "custom_ui_input",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requestExtensionCustomUi<T>(
    factory: unknown,
    options?: unknown,
  ): Promise<T> {
    if (typeof factory !== "function") return Promise.resolve(undefined as T);

    const id = randomUUID();
    const width = this.getCustomUiWidth(options);

    return new Promise<T>((resolve) => {
      let completed = false;
      const tui = createHeadlessCustomUiTui(
        () => {
          const custom = this.activeCustomUis.get(id);
          if (custom) this.emitCustomUiRender(id, custom);
        },
        width,
      );
      const finish = (value: T) => {
        if (completed) return;
        completed = true;
        resolve(value);
      };
      const done = (value: T) => {
        if (this.activeCustomUis.has(id)) {
          this.closeCustomUi(id, value);
        } else {
          finish(value);
        }
      };

      Promise.resolve()
        .then(() => factory(tui, PLAIN_TEXT_THEME, CUSTOM_UI_KEYBINDINGS, done))
        .then((component) => {
          if (completed) {
            try {
              (component as CustomUiComponent | undefined)?.dispose?.();
            } catch {
              // Ignore dispose errors from a component completed before mounting.
            }
            return;
          }
          if (!component || typeof component !== "object" || typeof (component as CustomUiComponent).render !== "function") {
            finish(undefined as T);
            return;
          }
          const custom: ActiveCustomUi = {
            component: component as CustomUiComponent,
            width,
            resolve: (value) => finish(value as T),
            settled: false,
          };
          this.activeCustomUis.set(id, custom);
          this.emitCustomUiRender(id, custom);
        })
        .catch((error) => {
          if (completed) return;
          this.emit({
            type: "extension_error",
            extensionPath: `custom-ui:${id}`,
            event: "custom_ui",
            error: error instanceof Error ? error.message : String(error),
          });
          finish(undefined as T);
        });
    });
  }

  private emitUiPromptLifecycle(
    type: "ui_prompt_start" | "ui_prompt_end",
    kind: UIPromptKind,
    title?: string,
  ): void {
    const event = {
      type,
      reason: "ui_prompt" as const,
      kind,
      ...(title ? { title } : {}),
    };
    try {
      void this.inner.extensionRunner.emit?.(event);
    } catch {
      // Notification-only; never block the prompt on extension handlers.
    }
    this.emit(event);
  }

  private async withUiPrompt<T>(
    kind: UIPromptKind,
    title: string | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    this.uiPromptDepth += 1;
    if (this.uiPromptDepth === 1) this.emitUiPromptLifecycle("ui_prompt_start", kind, title);
    try {
      return await work();
    } finally {
      this.uiPromptDepth = Math.max(0, this.uiPromptDepth - 1);
      if (this.uiPromptDepth === 0) this.emitUiPromptLifecycle("ui_prompt_end", kind, title);
    }
  }

  private requestExtensionUi<T>(
    request: ExtensionUiRequestBody,
    defaultValue: T,
    parseResponse: (response: ExtensionUiResponse) => T,
    timeout?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) return Promise.resolve(defaultValue);

    const id = randomUUID();
    const fullRequest = {
      type: "extension_ui_request",
      id,
      ...request,
      ...(timeout ? { timeout, expiresAt: Date.now() + timeout } : {}),
    };

    return new Promise((resolve) => {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        signal?.removeEventListener("abort", onAbort);
        this.pendingUiRequests.delete(id);
        this.pendingUiResponses.delete(id);
      };
      const settle = (value: T) => {
        cleanup();
        resolve(value);
      };
      const onAbort = () => settle(defaultValue);

      if (timeout) timeoutId = setTimeout(() => settle(defaultValue), timeout);
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pendingUiRequests.set(id, fullRequest as AgentEvent);
      this.pendingUiResponses.set(id, {
        resolve: (response) => settle(parseResponse(response)),
        cancel: () => settle(defaultValue),
      });
      this.emit(fullRequest as AgentEvent);
    });
  }

  private createExtensionUiContext(): ExtensionUiContextLike {
    return {
      select: (title, options, opts) => this.withUiPrompt("select", title, () => this.requestExtensionUi(
        { method: "select", title, options, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      )),
      confirm: (title, message, opts) => this.withUiPrompt("confirm", title, () => this.requestExtensionUi(
        { method: "confirm", title, message, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        false,
        (response) => "confirmed" in response ? response.confirmed : false,
        opts?.timeout,
        opts?.signal,
      )),
      input: (title, placeholder, opts) => this.withUiPrompt("input", title, () => this.requestExtensionUi(
        { method: "input", title, ...(placeholder !== undefined ? { placeholder } : {}), ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      )),
      editor: (title, prefill, opts) => this.withUiPrompt("editor", title, () => this.requestExtensionUi(
        { method: "editor", title, ...(prefill !== undefined ? { prefill } : {}), ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      )),
      notify: (message, type) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "notify",
          message,
          notifyType: type,
        } as ExtensionUiRequest as AgentEvent);
      },
      onTerminalInput: () => () => {},
      setStatus: (key, text) => {
        if (text === undefined) this.extensionStatuses.delete(key);
        else this.extensionStatuses.set(key, text);
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setStatus",
          statusKey: key,
          statusText: text,
        } as ExtensionUiRequest as AgentEvent);
      },
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: (key, content, options) => {
        if (!this._alive || this.extensionWidgetsResetting) return;
        if (typeof content === "function") {
          this.setExtensionWidgetFactory(
            key,
            content as unknown as ExtensionWidgetFactory,
            options,
          );
          return;
        }
        if (content !== undefined && !Array.isArray(content)) return;
        if (content === undefined) {
          this.clearExtensionWidget(key);
          return;
        }
        const generation = this.activeExtensionWidgets.has(key)
          ? this.clearExtensionWidget(key)
          : this.nextExtensionWidgetGeneration(key);
        if (this.extensionWidgetGenerations.get(key) !== generation) return;
        this.extensionWidgets.set(key, {
          key,
          lines: content,
          placement: options?.placement ?? "aboveEditor",
          ...(options?.title !== undefined ? { title: options.title } : {}),
        });
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setWidget",
          widgetKey: key,
          widgetLines: content,
          widgetPlacement: options?.placement,
          ...(options?.title !== undefined ? { widgetTitle: options.title } : {}),
        } as ExtensionUiRequest as AgentEvent);
      },
      setFooter: () => {},
      setHeader: () => {},
      setTitle: (title) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setTitle",
          title,
        } as ExtensionUiRequest as AgentEvent);
      },
      custom: <T = unknown>(factory: unknown, options?: unknown) => this.withUiPrompt("custom", undefined, () => this.requestExtensionCustomUi<T>(factory, options)),
      pasteToEditor: (text) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "set_editor_text",
          text,
        } as ExtensionUiRequest as AgentEvent);
      },
      setEditorText: (text) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "set_editor_text",
          text,
        } as ExtensionUiRequest as AgentEvent);
      },
      getEditorText: () => "",
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      get theme() { return PLAIN_TEXT_THEME; },
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: "Theme switching is not supported in Pi Web extension UI yet" }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    };
  }

  private createExtensionCommandContextActions(): ExtensionCommandContextActionsLike {
    return {
      waitForIdle: async () => {
        const agent = this.inner.agent as { waitForIdle?: () => Promise<void> };
        await agent.waitForIdle?.();
      },
      newSession: async () => ({ cancelled: true }),
      fork: async () => ({ cancelled: true }),
      navigateTree: async (targetId, options) => {
        const result = await this.inner.navigateTree(targetId, { summarize: options?.summarize });
        return { cancelled: result.cancelled };
      },
      switchSession: async () => ({ cancelled: true }),
      reload: async () => {
        this.extensionStatuses.clear();
        this.resetExtensionWidgetsForReload();
        this.syncProjectTrust();
        await this.inner.reload({
          beforeSessionStart: () => {
            this.inner.extensionRunner.setUIContext?.(this.createExtensionUiContext(), "rpc");
          },
        });
        this.syncSystemPromptOverride();
      },
    };
  }

  private syncProjectTrust(): void {
    const status = getProjectTrustStatus(this.cwd, getAgentDir());
    this.inner.settingsManager.setProjectTrusted(status.trusted);
  }
}

// ============================================================================
// Session registry
// ============================================================================

declare global {
  var __piSessions: Map<string, AgentSessionWrapper> | undefined;
  var __piStartLocks: Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> | undefined;
  var __piStartingSessionCwds: Map<string, number> | undefined;
  var __piRunningListeners: Set<(ids: string[]) => void> | undefined;
}

function getRegistry(): Map<string, AgentSessionWrapper> {
  if (!globalThis.__piSessions) {
    globalThis.__piSessions = new Map();
    const destroy = () => globalThis.__piSessions?.forEach((session) => session.destroy());
    const shutdown = () => {
      closeAllAgentEventStreams();
      const sessions = Array.from(globalThis.__piSessions?.values() ?? []);
      const settled = Promise.allSettled(sessions.map((session) => session.shutdown()));
      // Bounded: a live turn's provider socket, an extension's timer, or an MCP
      // child process keeps the event loop alive long after the HTTP server is
      // closed, and systemd then waits its whole TimeoutStopSec (90s) before
      // SIGKILL. Flush what we can, then leave deterministically.
      const forceExit = setTimeout(() => process.exit(0), SHUTDOWN_EXIT_GRACE_MS);
      forceExit.unref();
      void settled.finally(() => process.exit(0));
    };
    // Node cannot await work from an exit handler; direct destruction starts
    // extension cleanup synchronously as a final best effort.
    process.once("exit", destroy);
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }
  return globalThis.__piSessions;
}

/**
 * Shut down the least recently used idle wrappers beyond `MAX_IDLE_SESSIONS`.
 * Running, leased, and in-progress-teardown wrappers are never candidates.
 */
export function evictSessionsOverCap(keepId?: string): string[] {
  // `0` disables the bound; otherwise the cap counts the session being created,
  // so a user's "keep 8 warm sessions" means 8 wrappers in total.
  if (MAX_IDLE_SESSIONS <= 0) return [];
  const cap = Math.max(0, MAX_IDLE_SESSIONS - 1);
  const registry = getRegistry();
  const evicted = selectSessionsToEvict(
    [...registry.entries()].map(([id, wrapper]) => ({
      id,
      lastUsedAt: wrapper.idleSince,
      running: wrapper.isRunning(),
      leased: wrapper.hasActiveSessionLease(),
      shuttingDown: wrapper.isShuttingDown(),
    })),
    cap,
    { keepId },
  );
  for (const id of evicted) {
    debugSession("lru eviction", { sessionId: id, cap: MAX_IDLE_SESSIONS });
    void registry.get(id)?.shutdown().catch((error) => {
      console.warn(
        "[pi-web] LRU eviction failed:",
        error instanceof Error ? error.message : error,
      );
    });
  }
  return evicted;
}

// Built-in subagent runtime (ported from upstream v0.9.1). Children are created
// in-process through this server's own pi runtime, so a child gets the same
// tools and PATH as its parent instead of spawning a separate `pi` CLI.
const SUBAGENT_CONTROLLER = createSubagentController({
  getSession: (sessionId) => getRpcSession(sessionId),
  registerSession: (inner, options) => {
    // The controller creates the child with the matching override holder; without it the
    // wrapper's own holder is inert (nothing registered the handler) but harmless.
    const wrapper = new AgentSessionWrapper(
      inner,
      options?.systemPromptOverride ?? createSystemPromptOverride(),
    );
    if (options?.exactSystemPrompt !== undefined) {
      wrapper.setExactSystemPrompt(options.exactSystemPrompt);
    }
    if (options?.chatOnly) wrapper.setForceEmptySystemPrompt(true);
    const childId = inner.sessionId as string;
    const childFile = inner.sessionFile as string | undefined;
    if (childFile) cacheSessionPath(childId, childFile);
    wrapper.onDestroy(() => getRegistry().delete(childId));
    getRegistry().set(childId, wrapper);
    // Subagent children count toward the warm-wrapper bound too; a running child
    // is never a candidate.
    evictSessionsOverCap(childId);
    wrapper.start();
    wrapper.beginExtensionBinding({ forceEmptySystemPrompt: options?.chatOnly === true });
  },
  reopenSession: async (sessionId, sessionFile) => {
    const { session } = await startRpcSession(sessionId, sessionFile, undefined);
    // Extension binding inside startRpcSession is fire-and-forget; callers that
    // deliver work into the reopened session (e.g. batched subagent completion
    // notifications) must not race a half-bound runtime. The old notifyParent
    // path awaited waitUntilReady for the same reason (review P2-2).
    await session.waitUntilReady();
    return session;
  },
  resolveSessionPath,
  invalidateSessionList: invalidateSessionListCache,
  isBuiltInSubagentsEnabled,
});

export function listSubagentRuns() {
  return SUBAGENT_CONTROLLER.listRuns();
}

export function steerSubagent(sessionId: string, message: string) {
  return SUBAGENT_CONTROLLER.steer(sessionId, message);
}

export function abortSubagent(sessionId: string) {
  return SUBAGENT_CONTROLLER.abort(sessionId);
}

function getLocks(): Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> {
  if (!globalThis.__piStartLocks) globalThis.__piStartLocks = new Map();
  return globalThis.__piStartLocks;
}

function normalizeRpcCwd(cwd: string): string {
  const resolvedCwd = resolve(cwd);
  try {
    return realpathSync(resolvedCwd);
  } catch {
    return resolvedCwd;
  }
}

function getStartingSessionCwds(): Map<string, number> {
  if (!globalThis.__piStartingSessionCwds) globalThis.__piStartingSessionCwds = new Map();
  return globalThis.__piStartingSessionCwds;
}

function trackStartingSession(cwd: string): () => void {
  const startingCwds = getStartingSessionCwds();
  const key = normalizeRpcCwd(cwd);
  startingCwds.set(key, (startingCwds.get(key) ?? 0) + 1);
  return () => {
    const remaining = (startingCwds.get(key) ?? 1) - 1;
    if (remaining > 0) startingCwds.set(key, remaining);
    else startingCwds.delete(key);
  };
}

export function getRpcSession(sessionId: string): AgentSessionWrapper | undefined {
  return getRegistry().get(sessionId);
}

/**
 * Cache warming is a pi-wide setting (0.86), read from the global settings file.
 * `cwd` only affects project-level overrides.
 */
export function getRpcCacheWarmingMode(cwd?: string): CacheWarmingMode {
  const registry = globalThis.__piSessions;
  for (const wrapper of registry?.values() ?? []) {
    if (wrapper.isAlive()) return wrapper.inner.settingsManager.getCacheWarmingMode();
  }
  return SettingsManager.create(cwd ?? process.cwd(), getAgentDir()).getCacheWarmingMode();
}

/** Persist the mode and apply it to every live session, so no restart is needed. */
export function applyRpcCacheWarmingMode(mode: CacheWarmingMode, cwd?: string): number {
  let applied = 0;
  for (const wrapper of getRegistry().values()) {
    if (!wrapper.isAlive()) continue;
    wrapper.inner.setCacheWarmingMode(mode);
    applied += 1;
  }
  if (applied === 0) SettingsManager.create(cwd ?? process.cwd(), getAgentDir()).setCacheWarmingMode(mode);
  return applied;
}

/**
 * Pi-wide queue delivery modes. Read the global layer only: this control writes
 * global settings, so a project override must not mask the value it shows.
 */
export function getRpcQueueModes(cwd?: string): { steeringMode: QueueMode; followUpMode: QueueMode } {
  const registry = globalThis.__piSessions;
  for (const wrapper of registry?.values() ?? []) {
    if (!wrapper.isAlive()) continue;
    return queueModesFromGlobal(wrapper.inner.settingsManager.getGlobalSettings());
  }
  const settings = SettingsManager.create(cwd ?? process.cwd(), getAgentDir());
  return queueModesFromGlobal(settings.getGlobalSettings());
}

/**
 * Persist the supplied modes, apply them to every live session, and wait for the
 * SDK's queued writes so real storage failures surface instead of reporting success.
 */
export async function applyRpcQueueModes(
  modes: { steeringMode?: QueueMode; followUpMode?: QueueMode },
  cwd?: string,
): Promise<{ sessions: number; errors: string[] }> {
  const managers = new Set<SettingsManager>();
  let applied = 0;
  for (const wrapper of getRegistry().values()) {
    if (!wrapper.isAlive()) continue;
    if (modes.steeringMode !== undefined) wrapper.inner.setSteeringMode(modes.steeringMode);
    if (modes.followUpMode !== undefined) wrapper.inner.setFollowUpMode(modes.followUpMode);
    managers.add(wrapper.inner.settingsManager);
    applied += 1;
  }
  if (applied === 0) {
    const settings = SettingsManager.create(cwd ?? process.cwd(), getAgentDir());
    if (modes.steeringMode !== undefined) settings.setSteeringMode(modes.steeringMode);
    if (modes.followUpMode !== undefined) settings.setFollowUpMode(modes.followUpMode);
    managers.add(settings);
  }
  const errors: string[] = [];
  for (const manager of managers) {
    await manager.flush();
    for (const error of manager.drainErrors()) errors.push(error.error.message);
  }
  return { sessions: applied, errors };
}

/** Global image auto-resize. Project overrides stay out of this switch. */
export function getRpcImageAutoResize(cwd?: string): boolean {
  const registry = globalThis.__piSessions;
  for (const wrapper of registry?.values() ?? []) {
    if (!wrapper.isAlive()) continue;
    return wrapper.inner.settingsManager.getGlobalSettings().images?.autoResize ?? true;
  }
  return SettingsManager.create(cwd ?? process.cwd(), getAgentDir()).getGlobalSettings().images?.autoResize ?? true;
}

/**
 * Persist the global toggle. Idle sessions reload so the `read` tool, which
 * snapshots the flag at build time, picks it up. A running session is left
 * alone and keeps the previous tool until it starts again.
 */
export async function applyRpcImageAutoResize(enabled: boolean, cwd?: string): Promise<number> {
  let applied = 0;
  const reloads: Promise<void>[] = [];
  for (const wrapper of getRegistry().values()) {
    if (!wrapper.isAlive()) continue;
    wrapper.inner.settingsManager.setImageAutoResize(enabled);
    applied += 1;
    if (wrapper.isRunning()) continue;
    reloads.push(Promise.resolve(wrapper.inner.reload()).catch((error: unknown) => {
      console.error(`[pi-web] failed to reload session ${wrapper.sessionId} after image resize change:`, error);
    }));
  }
  if (applied === 0) SettingsManager.create(cwd ?? process.cwd(), getAgentDir()).setImageAutoResize(enabled);
  await Promise.all(reloads);
  return applied;
}

export async function refreshRpcSessionModelConfigs(): Promise<number> {
  const registry = globalThis.__piSessions;
  if (!registry) return 0;

  let refreshed = 0;
  for (const wrapper of registry.values()) {
    if (!wrapper.isAlive()) continue;
    try {
      await wrapper.inner.modelRuntime.refresh({ allowNetwork: false });
      refreshed += 1;
    } catch (error) {
      console.error(`[pi-web] failed to refresh model config for session ${wrapper.sessionId}:`, error);
    }
  }
  return refreshed;
}

function runtimeMessageText(entry: SessionMessageEntry): string {
  if (entry.message.role === "bashExecution") return "";
  const content = entry.message.content;
  if (typeof content === "string") return content;
  return content
    .map((block) => block.type === "text" ? block.text : "")
    .filter(Boolean)
    .join(" ");
}

function runtimeMessageActivityMs(entry: SessionMessageEntry): number | undefined {
  if (entry.message.role !== "user" && entry.message.role !== "assistant") return undefined;
  if (typeof entry.message.timestamp === "number") return entry.message.timestamp;
  const timestamp = new Date(entry.timestamp).getTime();
  return Number.isNaN(timestamp) ? undefined : timestamp;
}

/**
 * Return live sessions that should be visible in the session list. Pi delays
 * the first JSONL flush until an assistant message exists, so an accepted new
 * prompt must temporarily be described from its in-memory SessionManager.
 */
export function getRpcSessionInfos(): SessionInfo[] {
  const sessions: SessionInfo[] = [];
  for (const session of getRegistry().values()) {
    if (!session.isAlive()) continue;

    const manager = session.inner.sessionManager;
    const header = manager.getHeader();
    const entries = manager.getEntries() as unknown as Array<
      { type: string; timestamp: string } | SessionMessageEntry
    >;
    const messages = entries.filter((entry): entry is SessionMessageEntry => entry.type === "message");
    const firstUserMessage = messages.find((entry) => entry.message.role === "user");
    const sessionFile = manager.getSessionFile() ?? session.sessionFile;
    const persisted = Boolean(sessionFile && existsSync(sessionFile));

    // An ensure_session call creates an idle, empty runtime while the composer
    // loads commands. Do not leak it into history before a prompt is accepted.
    if (!persisted && (!session.isRunning() || !firstUserMessage)) continue;

    const created = header?.timestamp
      ?? entries[0]?.timestamp
      ?? new Date().toISOString();
    const headerTimestamp = new Date(created).getTime();
    let lastActivityMs = Number.isNaN(headerTimestamp) ? Date.now() : headerTimestamp;
    for (const message of messages) {
      const activityMs = runtimeMessageActivityMs(message);
      if (activityMs !== undefined) lastActivityMs = Math.max(lastActivityMs, activityMs);
    }

    sessions.push({
      path: sessionFile ?? "",
      id: header?.id ?? session.sessionId,
      cwd: header?.cwd ?? session.cwd,
      name: manager.getSessionName(),
      created,
      modified: new Date(lastActivityMs).toISOString(),
      messageCount: messages.length,
      firstMessage: firstUserMessage ? runtimeMessageText(firstUserMessage) || "(no messages)" : "(no messages)",
      transient: !persisted,
    });
  }
  return sessions;
}

export function hasBusyRpcSessionForCwd(cwd: string): boolean {
  const targetCwd = normalizeRpcCwd(cwd);
  if (getStartingSessionCwds().has(targetCwd)) return true;
  return Array.from(getRegistry().values()).some(
    (session) => normalizeRpcCwd(session.cwd) === targetCwd && session.isRunning(),
  );
}

export async function destroyRpcSessionsForCwd(cwd: string): Promise<number> {
  const targetCwd = normalizeRpcCwd(cwd);
  const sessions = Array.from(getRegistry().values()).filter(
    (session) => normalizeRpcCwd(session.cwd) === targetCwd,
  );
  await Promise.all(sessions.map((session) => session.shutdown()));
  return sessions.length;
}

export function getRunningRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning()) ids.add(session.sessionId || sessionId);
    for (const childId of session.getLiveSubagentSessionIds()) ids.add(childId);
  }
  return [...ids];
}

// ----------------------------------------------------------------------------
// Running-status broadcaster
//
// Pushes the current set of running session ids to subscribers whenever any
// session's running state may have changed. This lets the sidebar receive live
// updates over SSE instead of polling. Listeners live on globalThis so they
// survive Next.js hot-reload.
// ----------------------------------------------------------------------------

function getRunningListeners(): Set<(ids: string[]) => void> {
  if (!globalThis.__piRunningListeners) globalThis.__piRunningListeners = new Set();
  return globalThis.__piRunningListeners;
}

/** Subscribe to running-session-id changes. Returns an unsubscribe function. */
export function subscribeRunningSessions(listener: (ids: string[]) => void): () => void {
  const listeners = getRunningListeners();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

let lastRunningSnapshot = "";

/**
 * Recompute the running-session-id set and, if it changed since the last
 * notification, broadcast it to subscribers.
 */
export function notifyRunningChange(): void {
  const listeners = getRunningListeners();
  if (listeners.size === 0) {
    // A future subscriber receives its own initial snapshot. Clear this one so
    // its first state transition cannot match stale state from an old listener.
    lastRunningSnapshot = "";
    return;
  }
  const ids = getRunningRpcSessionIds();
  const snapshot = JSON.stringify([...ids].sort());
  if (snapshot === lastRunningSnapshot) return;
  lastRunningSnapshot = snapshot;
  for (const listener of listeners) {
    try { listener(ids); } catch { /* ignore listener errors */ }
  }
}

/**
 * Get or create an AgentSession for the given session.
 * For new sessions (sessionFile === ""), pi generates its own id.
 * New sessions resolve enabledModels before construction so the initial model,
 * thinking pin, and SDK scopedModels share one settings snapshot.
 * Pass options.toolNames to pre-configure active tools (empty = all disabled).
 */
export async function startRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string | undefined,
  options: RpcSessionStartOptions = {},
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  const { toolNames, initialModel, thinkingLevel } = options;
  const registry = getRegistry();
  const locks = getLocks();

  const existing = registry.get(sessionId);
  if (existing?.isAlive()) return { session: existing, realSessionId: sessionId };

  const inflight = locks.get(sessionId);
  if (inflight) return inflight;

  let sessionManager: SessionManager;
  if (sessionFile) {
    sessionManager = SessionManager.open(sessionFile, undefined);
  } else {
    if (!cwd) throw new Error("cwd is required for a new session");
    sessionManager = SessionManager.create(cwd, undefined);
  }
  const sessionCwd = sessionManager.getCwd();
  // A reopened child session carries its profile's resource snapshot, so it runs
  // with the profile's tools instead of the Pi Web defaults.
  const subagentResources = sessionFile
    ? readSubagentSessionResources(sessionManager.getEntries() as unknown as SessionEntry[])
    : null;
  const subagentLoadsResources = Boolean(
    subagentResources?.loadExtensions || subagentResources?.loadSkills,
  );
  // Pure chat child: a profile with no tools and no extension/skill resources.
  const chatOnly = Boolean(
    subagentResources && subagentResources.tools?.length === 0 && !subagentLoadsResources,
  );
  const finishStartingSession = trackStartingSession(sessionCwd);
  const starting = (async () => {
    // Some extensions access the SDK's global theme even outside the terminal UI.
    if (!chatOnly) initTheme();
    const agentDir = getAgentDir();

    // Determine which tools to pass based on requested toolNames.
    // Since v0.68.0, session creation expects string[] tool names instead of Tool[] instances.
    let toolsOption: string[] | undefined = subagentResources?.tools;
    if (!subagentResources && toolNames !== undefined) {
      // toolNames === [] -> "all off" (an empty allow-list disables every tool).
      // Otherwise DO NOT pass a builtin-only allow-list: passing CODING_TOOL_NAMES
      // set allowedToolNames to coding builtins only, which filtered every
      // extension/package-provided tool (e.g. subagents, web access) out of the
      // tool registry — so they were unavailable in Pi Web sessions even though the
      // `pi` CLI keeps them. Leaving the allow-list unset lets the SDK register all
      // tools (and activate extension tools); we narrow the ACTIVE set below.
      toolsOption = toolNames.length === 0 ? [] : undefined;
    }

    // Build services first so extension-registered providers are available
    // before the SDK restores the saved model from the session file.
    // Gate untrusted project extensions so opening a repository does not run
    // its .pi/extensions code automatically (see lib/project-trust.ts, #236).
    const trustReloadOptions = subagentResources
      ? subagentLoadsResources
        ? projectTrustReloadOptions(sessionCwd, agentDir)
        : undefined
      : projectTrustReloadOptions(sessionCwd, agentDir);
    installEmbeddedHostCompat();
    const reasoningRouter = createReasoningRouterExtension();
    const mcpIndirectGate = { indirectReachable: canReachIndirectMcpTools(toolNames) };
    const mcpControlsRef: { current: LazyMcpControls | null } = { current: null };
    const mcpAgentDir = getAgentDir();
    const readMcpConfig = () => loadMcpConfigForSession({
      agentDir: mcpAgentDir,
      cwd: sessionCwd,
      projectTrusted: getProjectTrustStatus(sessionCwd, mcpAgentDir).trusted,
    });
    const readReachableMcpServers = (): LazyMcpServer[] =>
      filterReachableMcpServers(readMcpConfig().servers, {
        canReachIndirect: mcpIndirectGate.indirectReachable,
      }).map((server) => ({ name: server.name, config: server.config }));
    const embeddedHost = createEmbeddedHostCompatExtension({ cwd: sessionCwd });
    // Pi 0.86 forces prompts from a `before_agent_start` handler; this holder is the live value
    // the wrapper writes (chat-only sessions empty it, subagent profiles replace it).
    const systemPromptOverride = createSystemPromptOverride();
    const systemPromptOverrideExtension = createSystemPromptOverrideExtension(systemPromptOverride);
    const settingsManager = SettingsManager.create(sessionCwd, agentDir);
    const services = await createAgentSessionServices({
      cwd: sessionCwd,
      agentDir,
      settingsManager,
      resourceLoaderOptions: subagentResources
        ? {
            noExtensions: !subagentResources.loadExtensions,
            noSkills: !subagentResources.loadSkills,
            noPromptTemplates: true,
            noThemes: true,
            noContextFiles: true,
            extensionFactories: [systemPromptOverrideExtension],
            appendSystemPrompt: subagentResources.appendSystemPrompt,
          }
        : {
            extensionFactories: [
              ...piWebBuiltinExtensions({
                canReachIndirectMcp: () => mcpIndirectGate.indirectReachable,
                loadMcpServers: readReachableMcpServers,
                loadMcpConfig: readMcpConfig,
                onMcpControls: (controls) => { mcpControlsRef.current = controls; },
              }),
              systemPromptOverrideExtension,
              createProjectCommandBashExtension({
                cwd: sessionCwd,
                settings: settingsManager,
              }),
              embeddedHost,
              reasoningRouter,
              createSubagentExtension(
                SUBAGENT_CONTROLLER.extensionRuntime,
                () => listSubagentProfiles(sessionCwd),
                isBuiltInSubagentsEnabled,
              ),
            ],
            extensionsOverride: (base) => preferUserBashExtension(preferPiWebSubagentExtension(base)),
            // Pi Web always prefers AGENTS.md: the SDK hardcodes AGENTS.override.md
            // first and exposes no setting to change it (see lib/context-files.ts).
            agentsFilesOverride: preferAgentsMdContextFiles,
          },
      ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
    });
    await adoptCustomModels(services.settingsManager, services.modelRuntime);
    const scope = await resolveVisibleModels(
      services.modelRuntime,
      services.settingsManager.getEnabledModels(),
    );
    const defaultProvider = services.settingsManager.getDefaultProvider();
    const defaultModelId = services.settingsManager.getDefaultModel();
    const hasExistingMessages = sessionManager.getBranch().some((entry) => entry.type === "message");
    const initial = hasExistingMessages
      ? { scopedModels: [...scope.scopedModels] }
      : selectInitialModelScope(scope, {
        ...(initialModel ? { requestedModel: initialModel } : {}),
        ...(defaultProvider && defaultModelId
          ? { defaultModel: { provider: defaultProvider, modelId: defaultModelId } }
          : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
      });
    const { session: inner } = await createAgentSessionFromServices({
      services,
      sessionManager,
      ...(initial.model ? { model: initial.model } : {}),
      ...(initial.thinkingLevel ? { thinkingLevel: initial.thinkingLevel } : {}),
      ...(initial.scopedModels.length > 0 ? { scopedModels: initial.scopedModels } : {}),
      ...(toolsOption !== undefined ? { tools: toolsOption } : {}),
      ...(subagentResources ? { excludeTools: [...SUBAGENT_CONTROL_TOOL_NAMES] } : {}),
    });

    // Startup after creation can still fail (preferences persist, tool
    // activation). Dispose the fresh session instead of leaking it without a
    // registry entry or idle timer.
    try {
      const persistedPreferences = await persistExplicitStartupPreferences(
        services.settingsManager,
        { ...(initialModel ? { model: initialModel } : {}) },
        {
          ...(inner.model
            ? { model: { provider: inner.model.provider, modelId: inner.model.id } }
            : {}),
        },
      );
      if (persistedPreferences.modelDefaultChanged) invalidateModelsCache();

      // If specific tool names were requested (non-empty), set the active tools to the
      // requested builtin coding tools PLUS all extension/package tools, so installed
      // extensions stay usable in Pi Web just like in the `pi` CLI.
      if (toolNames && toolNames.length > 0) {
        inner.setActiveToolsByName(withExtensionTools(inner, toolNames));
      }
    } catch (error) {
      try {
        inner.dispose();
      } catch { /* already disposed */ }
      throw error;
    }

    const wrapper = new AgentSessionWrapper(inner, systemPromptOverride);
    // When all tools are disabled, clear the system prompt entirely.
    // Pi always renders a non-empty prompt even with no tools; the override handler keeps it
    // forced after extension resource discovery and reloads as well.
    if (toolNames?.length === 0 || chatOnly) {
      wrapper.setForceEmptySystemPrompt(true);
    }
    // The profile's prompt snapshot replaces whatever the resource loader built.
    if (subagentResources?.exactSystemPrompt !== undefined) {
      wrapper.setExactSystemPrompt(subagentResources.exactSystemPrompt);
    }
    wrapper.mcpIndirectGate = mcpIndirectGate;
    wrapper.mcpControls = mcpControlsRef;
    wrapper.start();

    const realSessionId = inner.sessionId as string;
    const realSessionFile = inner.sessionFile as string | undefined;
    if (realSessionFile) cacheSessionPath(realSessionId, realSessionFile);

    wrapper.onDestroy(() => registry.delete(realSessionId));
    registry.set(realSessionId, wrapper);
    evictSessionsOverCap(realSessionId);
    wrapper.beginExtensionBinding({ forceEmptySystemPrompt: toolNames?.length === 0 || chatOnly });

    return { session: wrapper, realSessionId };
  })().finally(() => {
    locks.delete(sessionId);
    finishStartingSession();
  });

  locks.set(sessionId, starting);
  return starting;
}
