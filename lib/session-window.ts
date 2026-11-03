import type { AgentMessage, SessionContext } from "./types";
import { isConversationSegmentAnchor } from "./chat-segment-boundary";

export const SESSION_MESSAGE_WINDOW = 80;
export const SESSION_INITIAL_MESSAGE_WINDOW = 20;
export const SESSION_WINDOW_INITIAL_BYTES = 512 * 1024;
export const SESSION_WINDOW_MAX_BYTES = 2 * 1024 * 1024;

/** Transcript pages may extend past `limit` to start at a conversation-segment anchor: max extra entries. */
export const SESSION_WINDOW_ANCHOR_BACKFILL_MAX_ENTRIES = 80;
/** Same guard, in serialized payload bytes, so one giant turn cannot blow up the page. */
export const SESSION_WINDOW_ANCHOR_BACKFILL_MAX_BYTES = 256 * 1024;

export function parseSessionWindowParams(searchParams: URLSearchParams): {
  limit: number;
  before?: string;
  leafId?: string;
} {
  const before = searchParams.get("before") || undefined;
  const leafId = searchParams.get("leafId") || undefined;
  const extra = {
    ...(before ? { before } : {}),
    ...(leafId ? { leafId } : {}),
  };
  const raw = searchParams.get("limit");
  if (raw == null) return { limit: SESSION_MESSAGE_WINDOW, ...extra };
  const parsed = Number.parseInt(raw, 10);
  const limit = Number.isFinite(parsed)
    ? Math.min(500, Math.max(1, parsed))
    : SESSION_MESSAGE_WINDOW;
  return { limit, ...extra };
}

export function historyItemKey(item: unknown): string {
  if (!item || typeof item !== "object") return String(item);
  const message = item as { role?: unknown; content?: unknown };
  const role = typeof message.role === "string" ? message.role : "";
  const content = message.content;
  if (typeof content === "string") return `${role}:${content}`;
  if (Array.isArray(content)) {
    const text = content
      .filter((block): block is { type?: unknown; text?: unknown } => !!block && typeof block === "object")
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
    return `${role}:${text}`;
  }
  return role;
}

function isThinkingOnlyAssistant(item: unknown): boolean {
  return !!item && typeof item === "object"
    && (item as { role?: unknown }).role === "assistant"
    && historyItemKey(item) === "assistant:";
}

function hasAssistantText(items: unknown[]): boolean {
  return items.some((item) => !!item && typeof item === "object"
    && (item as { role?: unknown }).role === "assistant"
    && historyItemKey(item) !== "assistant:");
}

function appendUnindexedTail<T>(items: T[], unindexed: T[], page: T[] = []): T[] {
  if (unindexed.length === 0) return items;
  // Thinking-only live rows key as "assistant:" and never match the jsonl
  // answer, so they stick after every loadSession until a full remount.
  const tail = hasAssistantText(items)
    ? unindexed.filter((item) => !isThinkingOnlyAssistant(item))
    : unindexed;
  if (tail.length === 0) return items;
  // A live row is already represented when the freshly loaded page carries the
  // same content. Matching only a suffix missed that whenever another unindexed
  // row followed it (SSE-appended rows carry no entry id, e.g. an injected
  // subagent report between disk-only assistant rows), which left the same
  // reply rendered twice until a full reload. Consume one page occurrence per
  // row so genuine repeats still survive; a row disk has not stored yet is kept.
  const available = new Map<string, number>();
  for (const item of page) {
    const key = historyItemKey(item);
    available.set(key, (available.get(key) ?? 0) + 1);
  }
  const kept: T[] = [];
  for (const item of tail) {
    const key = historyItemKey(item);
    const remaining = available.get(key) ?? 0;
    if (remaining > 0) {
      available.set(key, remaining - 1);
      continue;
    }
    kept.push(item);
  }
  return kept.length === 0 ? items : [...items, ...kept];
}

export function mergeWindowedHistory<T>(
  current: T[],
  currentIds: string[],
  incoming: T[],
  incomingIds: string[],
): { items: T[]; entryIds: string[] } {
  if (incomingIds.length === 0) {
    return { items: current, entryIds: currentIds };
  }
  const lastIncomingId = incomingIds[incomingIds.length - 1];
  const lastIncomingAt = currentIds.lastIndexOf(lastIncomingId);
  // A slower GET that started before jsonl flushed can finish after a newer
  // window already landed. Never replace a longer current path with that prefix.
  if (lastIncomingAt !== -1 && lastIncomingAt < currentIds.length - 1) {
    return { items: current, entryIds: currentIds };
  }
  const unindexedTail = current.length > currentIds.length
    ? current.slice(currentIds.length)
    : [];
  let items: T[];
  let entryIds: string[];
  if (currentIds.length === 0) {
    items = incoming;
    entryIds = incomingIds;
  } else {
    const incomingSet = new Set(incomingIds);
    const overlap = currentIds.findIndex((id) => incomingSet.has(id));
    if (overlap <= 0) {
      items = incoming;
      entryIds = incomingIds;
    } else {
      items = [...current.slice(0, overlap), ...incoming];
      entryIds = [...currentIds.slice(0, overlap), ...incomingIds];
    }
  }
  return { items: appendUnindexedTail(items, unindexedTail, incoming), entryIds };
}

function isVisibleWindowMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const role = (message as { role?: unknown }).role;
  return role === "user" || role === "assistant";
}

/** Tool results ride along; only user and assistant messages spend the window. */
export function visibleWindowCount(messages: readonly unknown[]): number {
  let count = 0;
  for (const message of messages) if (isVisibleWindowMessage(message)) count++;
  return count;
}

const anchorPayloadEncoder = new TextEncoder();

function messagePayloadBytes(message: unknown): number {
  try {
    const json = JSON.stringify(message);
    return json == null ? 0 : anchorPayloadEncoder.encode(json).byteLength;
  } catch {
    // An unstringifiable entry must not defeat the budget: stop backfilling.
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Entries-mode transcript pages cut mid-turn whenever the last-N boundary
 * lands inside a tool loop. Walk backwards from `start` to the nearest
 * conversation-segment anchor at or before it, strictly bounded so a
 * pathological turn can never blow up the page: at most
 * SESSION_WINDOW_ANCHOR_BACKFILL_MAX_ENTRIES extra entries and
 * SESSION_WINDOW_ANCHOR_BACKFILL_MAX_BYTES of added serialized payload.
 * Index 0 always qualifies — a complete prefix needs no client fallback.
 * Returns the original `start` when no anchor fits the budget; the client
 * render plan then handles the incomplete prefix itself.
 */
export function backfillWindowToSegmentAnchor(
  messages: readonly AgentMessage[],
  start: number,
): number {
  if (start <= 0 || isConversationSegmentAnchor(messages, start)) return start;
  let addedBytes = 0;
  const floor = Math.max(0, start - SESSION_WINDOW_ANCHOR_BACKFILL_MAX_ENTRIES);
  for (let index = start - 1; index >= floor; index--) {
    addedBytes += messagePayloadBytes(messages[index]);
    if (addedBytes > SESSION_WINDOW_ANCHOR_BACKFILL_MAX_BYTES) break;
    if (index === 0 || isConversationSegmentAnchor(messages, index)) return index;
  }
  return start;
}

export function sliceSessionContext(
  context: SessionContext,
  options: { limit: number; before?: string; mode?: "entries" | "visible" } = { limit: SESSION_MESSAGE_WINDOW },
): { context: SessionContext; hasMore: boolean; headAnchored?: boolean } {
  const ids = context.entryIds;
  let end = ids.length;
  if (options.before) {
    const idx = ids.indexOf(options.before);
    if (idx <= 0) {
      return {
        context: { ...context, messages: [], entryIds: [] },
        hasMore: false,
      };
    }
    end = idx;
  }
  let start = Math.max(0, end - options.limit);
  if (options.mode !== "entries") {
    let visible = 0;
    start = end;
    for (let index = end - 1; index >= 0; index--) {
      start = index;
      if (!isVisibleWindowMessage(context.messages[index])) continue;
      visible++;
      if (visible >= options.limit) break;
    }
  } else {
    start = backfillWindowToSegmentAnchor(context.messages, start);
  }
  return {
    context: {
      ...context,
      messages: context.messages.slice(start, end),
      entryIds: ids.slice(start, end),
    },
    hasMore: start > 0,
    ...(options.mode === "entries" ? { headAnchored: start === 0 || isConversationSegmentAnchor(context.messages, start) } : {}),
  };
}
