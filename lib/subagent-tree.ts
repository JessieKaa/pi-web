import type { SubagentLifecycleState, SubagentTreeNode, SubagentTreeResponse } from "./api-types";
import type { SessionInfo, SubagentSessionStatus } from "./types";
import { attachSessionRelations, isReservedSubagentSessionName } from "./session-relations";

// ============================================================================
// Durable/live merge for the root-scoped subagent tree.
//
// Durable session ancestry defines the tree. Exact live (runId, index) state
// overrides only lifecycle, activity, and timing. A durable node without a
// matching live record is `inactive`; the server must never fabricate a
// terminal outcome or timing from session metadata.
// ============================================================================

/**
 * Live run record for one child, in the shape the tree joins on. The built-in
 * runtime supplies these straight from the in-process controller, so there is
 * no plugin handshake and no timeout to model here.
 */
type SubagentRunState =
  | "queued"
  | "running"
  | "paused"
  | "complete"
  | "failed"
  | "stopped"
  | "rejected";

interface SubagentRunEntry {
  runId: string;
  index?: number;
  parentRunId?: string;
  parentIndex?: number;
  agent: string;
  label?: string;
  state: SubagentRunState;
  activityState?: string;
  currentTool?: string;
  currentPath?: string;
  startedAt?: number;
  lastActivityAt?: number;
  endedAt?: number;
  updatedAt: number;
}

interface SubagentRunStatus {
  version: 1;
  entries: SubagentRunEntry[];
  total: number;
  omitted: number;
}

const LIVE_STATES = new Set<SubagentLifecycleState>([
  "starting",
  "queued",
  "running",
  "needs_attention",
  "paused",
]);

function controlsFor(state: SubagentLifecycleState): Pick<SubagentTreeNode, "canSteer" | "canInterrupt"> {
  // Steering and interrupting both go through the child's own wrapper, which only
  // starts on a live turn — a queued child accepts neither, so it gets no controls.
  const active = state === "running" || state === "needs_attention";
  return { canSteer: active, canInterrupt: active };
}

function lifecycleFromRun(entry: SubagentRunEntry): SubagentLifecycleState {
  if (entry.activityState === "needs_attention" && entry.state === "running") return "needs_attention";
  switch (entry.state) {
    case "queued": return "queued";
    case "running": return "running";
    case "paused": return "paused";
    case "complete": return "complete";
    case "failed": return "failed";
    case "stopped": return "stopped";
    case "rejected": return "rejected";
    default: return "running";
  }
}

function activityFromRun(entry: SubagentRunEntry): string | undefined {
  if (entry.currentTool) return entry.currentTool;
  if (entry.activityState === "needs_attention") return "needs_attention";
  return entry.activityState;
}

function addressOf(runId: string, index?: number): string {
  return `${runId}:${index ?? ""}`;
}

function sameMessage(left: string | undefined, right: string | undefined): boolean {
  const a = left?.trim();
  const b = right?.trim();
  return Boolean(a) && a === b;
}

/** Forked children clone the parent's first user prompt; that is not their task. */
function durableTask(
  session: SessionInfo,
  liveLabel: string | undefined,
  rootFirstMessage: string | undefined,
  parentFirstMessage: string | undefined,
): string {
  if (liveLabel) return liveLabel;
  const first = session.firstMessage?.trim();
  if (first && first !== "(no messages)"
    && !sameMessage(first, rootFirstMessage)
    && !sameMessage(first, parentFirstMessage)) {
    return firstLineOf(first);
  }
  if (session.name && !isReservedSubagentSessionName(session.name)) return session.name;
  return "";
}

/** The real task is the first line of the task prompt; the rest is generated boilerplate. */
function firstLineOf(message: string): string {
  const newline = message.indexOf("\n");
  return newline === -1 ? message : message.slice(0, newline);
}

function liveByAddress(runs: SubagentRunStatus | null): Map<string, SubagentRunEntry> {
  const byAddress = new Map<string, SubagentRunEntry>();
  for (const entry of runs?.entries ?? []) {
    const key = addressOf(entry.runId, entry.index);
    const existing = byAddress.get(key);
    if (!existing || (entry.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
      byAddress.set(key, entry);
    }
  }
  return byAddress;
}

interface DurableNode {
  session: SessionInfo;
  parentSessionId: string;
}

function primarySessionIds(related: SessionInfo[]): Set<string> {
  return new Set(
    related.filter((session) => session.sessionRole === "primary").map((session) => session.id),
  );
}

// Ownership: a subagent belongs to `rootId` when its resolved root is this
// root. Orphans (no parent) and subagents of another primary session are
// excluded. A root that is itself a subagent or missing (parent chain
// cycles, deleted parents) is ambiguous; attach those under this root.
function ownedByRoot(session: SessionInfo, rootId: string, primaryIds: Set<string>): boolean {
  if (session.sessionRole !== "subagent") return false;
  const rootSessionId = session.rootSessionId;
  if (rootSessionId === rootId) return true;
  if (rootSessionId === undefined) {
    // True orphans have no parent; broken parent chains still belong to the
    // nearest requested root so their history stays visible.
    return Boolean(session.parentSessionId);
  }
  return !primaryIds.has(rootSessionId);
}

export interface LiveSubagentOptions {
  isRunning: (sessionId: string) => boolean;
  /**
   * The controller's own run record for a child session. `status` is what tells a
   * queued run (waiting for a free slot, wrapper idle) from a running one — the
   * two are indistinguishable from the wrapper alone.
   */
  getRun?: (sessionId: string) => { profile?: string; description?: string; createdAt?: string; status?: SubagentSessionStatus } | null;
  now?: number;
}

/**
 * Live subagents owned by `rootId`, in the shape the tree joins on. The built-in
 * runtime keeps children in-process, so liveness is the child session's own
 * wrapper: a finished child drops out and its durable node reads `inactive`.
 */
export function collectLiveSubagentRuns(
  rootId: string,
  sessions: SessionInfo[],
  options: LiveSubagentOptions,
): SubagentRunStatus | null {
  const now = options.now ?? Date.now();
  const related = attachSessionRelations(sessions);
  const primaryIds = primarySessionIds(related);
  const entries: SubagentRunEntry[] = [];
  for (const session of related) {
    if (!ownedByRoot(session, rootId, primaryIds)) continue;
    if (!session.subagentRunId) continue;
    const run = options.getRun?.(session.id) ?? null;
    // A queued run has no wrapper activity yet, so `isRunning` misses it — only its
    // own run record proves the controller still holds it.
    if (run?.status !== "queued" && !options.isRunning(session.id)) continue;
    const startedAt = run?.createdAt ? Date.parse(run.createdAt) : Number.NaN;
    entries.push({
      runId: session.subagentRunId,
      ...(session.subagentIndex !== undefined ? { index: session.subagentIndex } : {}),
      agent: run?.profile ?? session.subagentAgent ?? "subagent",
      state: run?.status === "queued" ? "queued" : "running",
      ...(run?.description ? { label: run.description } : {}),
      ...(Number.isFinite(startedAt) ? { startedAt } : {}),
      updatedAt: now,
    });
  }
  return entries.length > 0 ? { version: 1, entries, total: entries.length, omitted: 0 } : null;
}

export function buildSubagentTree(input: {
  rootId: string;
  sessions: SessionInfo[];
  runs: SubagentRunStatus | null;
  rpcAvailable: boolean;
  unavailableReason?: SubagentTreeResponse["unavailableReason"];
  polledAt: number;
}): SubagentTreeResponse {
  const { rootId, sessions, runs, rpcAvailable, unavailableReason, polledAt } = input;
  const related = attachSessionRelations(sessions);
  const primaryIds = primarySessionIds(related);

  // Durable nodes owned by this root, keyed by session id.
  const durableBySessionId = new Map<string, DurableNode>();
  for (const session of related) {
    if (!ownedByRoot(session, rootId, primaryIds)) continue;
    durableBySessionId.set(session.id, {
      session,
      parentSessionId: session.parentSessionId ?? rootId,
    });
  }

  const live = liveByAddress(runs);
  // Durable parents keyed by their live address so nested placeholders can attach.
  const durableParentByAddress = new Map<string, string>();
  for (const durable of durableBySessionId.values()) {
    const session = durable.session;
    if (!session.subagentRunId) continue;
    durableParentByAddress.set(addressOf(session.subagentRunId, session.subagentIndex), session.id);
  }

  // Build durable nodes first (durable ancestry defines the tree).
  const childrenOf = new Map<string, SubagentTreeNode[]>();
  const nodesBySessionId = new Map<string, SubagentTreeNode>();
  const directChildren: SubagentTreeNode[] = [];
  const relatedById = new Map(related.map((session) => [session.id, session]));
  const rootFirstMessage = relatedById.get(rootId)?.firstMessage;

  const makeDurableNode = (durable: DurableNode): SubagentTreeNode => {
    const session = durable.session;
    const entry = session.subagentRunId
      ? live.get(addressOf(session.subagentRunId, session.subagentIndex))
      : undefined;
    const state: SubagentLifecycleState = entry ? lifecycleFromRun(entry) : "inactive";
    const controls = controlsFor(state);
    const parentFirstMessage = relatedById.get(durable.parentSessionId)?.firstMessage;
    const node: SubagentTreeNode = {
      sessionId: session.id,
      parentSessionId: durable.parentSessionId,
      runId: session.subagentRunId ?? "",
      ...(session.subagentIndex !== undefined ? { index: session.subagentIndex } : {}),
      agent: session.subagentAgent ?? "subagent",
      task: durableTask(session, entry?.label, rootFirstMessage, parentFirstMessage),
      state,
      ...(entry && activityFromRun(entry) ? { activity: activityFromRun(entry) } : {}),
      ...(entry?.startedAt !== undefined && state !== "inactive" ? { startedAt: entry.startedAt } : {}),
      ...(entry?.startedAt !== undefined && LIVE_STATES.has(state) && polledAt >= entry.startedAt
        ? { elapsedMs: polledAt - entry.startedAt }
        : {}),
      ...controls,
      children: [],
    };
    nodesBySessionId.set(session.id, node);
    return node;
  };

  // Cycle-safe parent resolution: parent must be a durable subagent under this
  // root and must not be the node itself or one of its descendants.
  const resolveDurableParent = (sessionId: string, candidateParentId: string | undefined): string => {
    if (!candidateParentId || candidateParentId === sessionId) return rootId;
    const parent = durableBySessionId.get(candidateParentId);
    if (!parent) return rootId;
    // Walk up from the candidate parent to reject cycles (parent chain loops).
    const visited = new Set<string>();
    let cursor: DurableNode | undefined = parent;
    while (cursor) {
      if (visited.has(cursor.session.id)) return rootId;
      visited.add(cursor.session.id);
      if (cursor.session.id === sessionId) return rootId;
      if (!cursor.parentSessionId || cursor.parentSessionId === rootId) break;
      cursor = durableBySessionId.get(cursor.parentSessionId);
    }
    return candidateParentId;
  };

  const rootNode: SubagentTreeNode = { sessionId: rootId, parentSessionId: "", runId: "", agent: "root", task: "", state: "inactive", canSteer: false, canInterrupt: false, children: [] };

  for (const durable of durableBySessionId.values()) {
    const node = makeDurableNode(durable);
    const parentId = resolveDurableParent(durable.session.id, durable.parentSessionId);
    if (parentId === rootId) {
      node.parentSessionId = rootId;
      directChildren.push(node);
    } else {
      node.parentSessionId = parentId;
      const list = childrenOf.get(parentId) ?? [];
      list.push(node);
      childrenOf.set(parentId, list);
    }
  }
  for (const [parentId, list] of childrenOf) {
    const parent = nodesBySessionId.get(parentId);
    if (parent) parent.children = list;
    else directChildren.push(...list);
  }

  // Live entries that did not join a durable node become starting placeholders.
  const joined = new Set<string>();
  for (const durable of durableBySessionId.values()) {
    if (!durable.session.subagentRunId) continue;
    const key = addressOf(durable.session.subagentRunId, durable.session.subagentIndex);
    if (live.has(key)) joined.add(key);
  }
  const placeholders: SubagentTreeNode[] = [];
  for (const [address, entry] of live) {
    if (joined.has(address)) continue;
    const parentSessionId = entry.parentRunId !== undefined
      ? (durableParentByAddress.get(addressOf(entry.parentRunId, entry.parentIndex)) ?? rootId)
      : rootId;
    const state: SubagentLifecycleState = "starting";
    const node: SubagentTreeNode = {
      sessionId: null,
      parentSessionId,
      runId: entry.runId,
      ...(entry.index !== undefined ? { index: entry.index } : {}),
      agent: entry.agent,
      task: entry.label || entry.agent,
      state,
      ...(entry.startedAt !== undefined ? { startedAt: entry.startedAt } : {}),
      ...(entry.startedAt !== undefined && polledAt >= entry.startedAt ? { elapsedMs: polledAt - entry.startedAt } : {}),
      canSteer: false,
      canInterrupt: false,
      children: [],
    };
    placeholders.push(node);
  }
  // Nested placeholders attach under their matching durable/live parent node.
  const placeholderByAddress = new Map<string, SubagentTreeNode>();
  for (const node of placeholders) placeholderByAddress.set(addressOf(node.runId, node.index), node);
  const topLevelPlaceholders: SubagentTreeNode[] = [];
  for (const node of placeholders) {
    const entry = live.get(addressOf(node.runId, node.index));
    const parentEntry = entry?.parentRunId !== undefined
      ? live.get(addressOf(entry.parentRunId, entry.parentIndex))
      : undefined;
    const durableParent = entry?.parentRunId !== undefined
      ? durableBySessionId.get(node.parentSessionId)
      : undefined;
    if (parentEntry) {
      const parentNode = placeholderByAddress.get(addressOf(parentEntry.runId, parentEntry.index))
        ?? (parentEntry.runId !== undefined ? nodesBySessionId.get(durableParentByAddress.get(addressOf(parentEntry.runId, parentEntry.index)) ?? "") : undefined);
      if (parentNode) {
        parentNode.children.push(node);
        continue;
      }
    } else if (durableParent) {
      const parentNode = nodesBySessionId.get(durableParent.session.id);
      if (parentNode) {
        parentNode.children.push(node);
        continue;
      }
    }
    topLevelPlaceholders.push(node);
  }

  // Newest-first sibling ordering, applied once after placeholders (nested
  // included) are attached so every sibling level — top level, durable
  // parents' children, placeholder parents' children — is ordered on one pass
  // and the parent-child hierarchy is only reordered within each level.
  //
  // Both timestamps live on the same wall-clock axis: durable nodes sort by
  // session.created (the timestamp that survives restarts), placeholders by
  // their run's startedAt. When a placeholder's durable session appears,
  // created ≈ startedAt, so the node keeps its position instead of jumping
  // between a sentinel extreme and a real time. runId then index break ties
  // deterministically, so equal-time siblings never shuffle between polls.
  const newestFirstKey = (node: SubagentTreeNode): [number, string, number] => {
    const session = node.sessionId ? durableBySessionId.get(node.sessionId)?.session : undefined;
    if (session) {
      const created = Date.parse(session.created);
      if (Number.isFinite(created)) return [created, node.runId, node.index ?? -1];
      // Corrupt/missing durable timestamp: fall back to the live start before
      // sinking the node to the oldest extreme.
      const started = node.startedAt;
      if (started !== undefined && Number.isFinite(started)) {
        return [started, node.runId, node.index ?? -1];
      }
      return [Number.NEGATIVE_INFINITY, node.runId, node.index ?? -1];
    }
    // Runtime-only placeholder: no durable session yet, so the live start is
    // the only age signal. A missing start is treated as newest — the run is
    // starting now, only its number is unknown.
    const started = node.startedAt;
    const time = started !== undefined && Number.isFinite(started)
      ? started
      : Number.POSITIVE_INFINITY;
    return [time, node.runId, node.index ?? -1];
  };
  const compareNewestFirst = (left: SubagentTreeNode, right: SubagentTreeNode): number => {
    const a = newestFirstKey(left);
    const b = newestFirstKey(right);
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return a[i] > b[i] ? -1 : 1;
    }
    return 0;
  };
  const sortSiblingsNewestFirst = (node: SubagentTreeNode, visited: Set<SubagentTreeNode>): void => {
    // Placeholder parent chains are attached by live address and can only loop
    // in cycles the root never reaches; the visited guard keeps this walk safe
    // regardless of how attachment evolves.
    if (visited.has(node)) return;
    visited.add(node);
    node.children.sort(compareNewestFirst);
    for (const child of node.children) sortSiblingsNewestFirst(child, visited);
  };
  rootNode.children = [...directChildren, ...topLevelPlaceholders];
  sortSiblingsNewestFirst(rootNode, new Set());

  return {
    rootSessionId: rootId,
    rpcAvailable,
    ...(unavailableReason ? { unavailableReason } : {}),
    nodes: rootNode.children,
    polledAt,
  };
}

const LIVE_SIDEBAR_STATES = new Set<SubagentLifecycleState>([
  "starting",
  "queued",
  "running",
  "needs_attention",
]);

/** Durable child session ids whose live run is still active. */
export function collectLiveSubagentSessionIds(
  sessions: SessionInfo[],
  runs: SubagentRunStatus | null,
): string[] {
  if (!runs) return [];
  const related = attachSessionRelations(sessions);
  const live = liveByAddress(runs);
  const ids: string[] = [];
  for (const session of related) {
    if (session.sessionRole !== "subagent" || !session.subagentRunId) continue;
    const entry = live.get(addressOf(session.subagentRunId, session.subagentIndex));
    if (!entry) continue;
    if (LIVE_SIDEBAR_STATES.has(lifecycleFromRun(entry))) ids.push(session.id);
  }
  return ids;
}

/** Resolves a child session owned by `rootId`, or null. */
export function findOwnedSubagent(
  rootId: string,
  childSessionId: string,
  sessions: SessionInfo[],
): SessionInfo | null {
  if (childSessionId === rootId) return null;
  const related = attachSessionRelations(sessions);
  const session = related.find((candidate) => candidate.id === childSessionId);
  if (!session || session.sessionRole !== "subagent") return null;
  if (session.rootSessionId !== rootId) return null;
  return session;
}
