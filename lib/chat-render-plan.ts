import type {
  AgentMessage,
  AssistantContentBlock,
  AssistantMessage,
  ThinkingContent,
} from "./types";
import { hasFinalAssistantAnswer, isConversationSegmentAnchor } from "./chat-segment-boundary";
import {
  getAssistantErrorMessage,
  splitAssistantDisplayGroups,
  type AssistantDisplayGroup,
} from "./message-display";

/** A pure description of the historical transcript; it deliberately has no React dependency. */
export type ChatRenderPlan = {
  items: ChatRenderPlanItem[];
  lastUserMessageIndex: number;
};

export type ChatRenderPlanItem = MessagePlanItem | ProcessPlanItem | ThinkingPlanItem;

export type MessagePlanItem = {
  kind: "message";
  sourceIndex: number;
  /** Stable source entry identity across older-history prepends. */
  entryKey: string;
  keyPrefix?: string;
  attachRef?: boolean;
  refIndex?: number;
  /** All source ordinals owned by this mounted outer wrapper. */
  refIndices?: number[];
  showTimestamp?: boolean;
  /** A display-only subset of an assistant entry's content. */
  assistantBlocks?: AssistantContentBlock[];
  /** Ordinals in the original message.content, not in the filtered subset. */
  assistantBlockIndices?: number[];
  omitUsage?: boolean;
  omitStatus?: boolean;
  /** The complete turn content used by the renderer to derive written files. */
  turnContent?: AssistantContentBlock[];
};

export type ProcessPlanItem = {
  kind: "process";
  key: string;
  refIndex?: number;
  refIndices?: number[];
  messageCount: number;
  toolCallCount: number;
  hasError: boolean;
  /** The loaded history begins mid-turn; counts cover only the loaded suffix. */
  partial?: boolean;
  children: Array<MessagePlanItem | ThinkingPlanItem>;
};

export type ThinkingPlanItem = {
  kind: "thinking";
  key: string;
  refIndex?: number;
  refIndices?: number[];
  segments: ThinkingSegmentPlan[];
};

export type ThinkingSegmentPlan = {
  block: ThinkingContent;
  blockIndex: number;
  entryId?: string;
  sessionId?: string;
  messageIndex: number;
  duration?: number;
};

export type BuildChatRenderPlanOptions = {
  messages: AgentMessage[];
  entryIds: string[];
  isStreaming: boolean;
  /** Earlier transcript entries exist outside this window. */
  historyHasMore?: boolean;
  /** Server assessment of whether the first entry is a real segment anchor. */
  headAnchored?: boolean;
  sessionId?: string;
};

function findFinalAssistantIndex(messages: AgentMessage[], startIdx: number, endIdx: number): number {
  let fallback = -1;
  for (let index = endIdx - 1; index >= startIdx; index--) {
    if (messages[index]?.role !== "assistant") continue;
    if (fallback === -1) fallback = index;
    if (hasFinalAssistantAnswer(messages[index])) return index;
  }
  return fallback;
}

type AssistantSourcePlan = {
  groups: AssistantDisplayGroup[];
  metadataGroup: number;
  refGroup: number;
  finalGroup: number;
  statusFallback: boolean;
};

/** Determine each source's owners once, without searching content by identity. */
function describeAssistantSource(source: AssistantMessage): AssistantSourcePlan {
  const groups = splitAssistantDisplayGroups(source);
  let lastVisible = -1;
  let lastTool = -1;
  let lastNonThinking = -1;
  groups.forEach((group, index) => {
    if (group.kind !== "thinking") lastNonThinking = index;
    if (group.kind === "tool") lastTool = index;
    else if (group.kind === "visible") lastVisible = index;
  });
  // The legacy final split ignores trailing thinking, but interior thinking
  // still bounds the answer. Its answer is the final non-thinking visible run.
  const finalGroup = lastNonThinking !== -1 && groups[lastNonThinking]!.kind === "visible"
    ? lastNonThinking : -1;
  const metadataGroup = finalGroup !== -1 ? finalGroup : lastVisible !== -1 ? lastVisible : lastTool;
  const statusFallback = metadataGroup === -1
    && (source.stopReason === "error" || source.stopReason === "aborted" || Boolean(source.usage));
  return {
    groups,
    metadataGroup,
    refGroup: statusFallback ? -1 : finalGroup !== -1 ? finalGroup : lastVisible !== -1 ? lastVisible : groups.length - 1,
    finalGroup,
    statusFallback,
  };
}

/**
 * Tools and thinking fold only in continuous runs between visible body rows.
 * Tool results retain their existing segment-level role: they do not become
 * process children. All assistant sources, including post-final tails, are
 * visited once through the segment end. Work is O(messages + content blocks).
 */
export function buildChatRenderPlan({
  messages,
  entryIds,
  isStreaming,
  historyHasMore = false,
  headAnchored,
  sessionId,
}: BuildChatRenderPlanOptions): ChatRenderPlan {
  let lastUserMessageIndex = -1;
  const visibleRefIndexByMessage = new Map<number, number>();
  let refIndex = 0;
  messages.forEach((source, index) => {
    if (source.role === "user") lastUserMessageIndex = index;
    if (source.role === "user" || source.role === "assistant") visibleRefIndexByMessage.set(index, refIndex++);
  });

  // Timestamp eligibility follows the original user-delimited semantics, but
  // does not rescan the remaining turn for each fragment or assistant source.
  const timestampEligible = new Set<number>();
  let laterAssistant = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const source = messages[index]!;
    if (source.role === "user") laterAssistant = false;
    if (source.role === "assistant") {
      if (!laterAssistant && !(isStreaming && index === messages.length - 1)) timestampEligible.add(index);
      laterAssistant = true;
    }
  }

  const message = (
    sourceIndex: number,
    options: Omit<MessagePlanItem, "kind" | "sourceIndex" | "entryKey" | "refIndex" | "refIndices"> = {},
  ): MessagePlanItem => {
    const ordinal = options.attachRef === false ? undefined : visibleRefIndexByMessage.get(sourceIndex);
    return {
      kind: "message",
      sourceIndex,
      entryKey: entryIds[sourceIndex] ?? `unindexed-${sourceIndex}`,
      refIndex: ordinal,
      refIndices: ordinal === undefined ? undefined : [ordinal],
      ...options,
      showTimestamp: options.showTimestamp ?? timestampEligible.has(sourceIndex),
    };
  };

  const rendered: ChatRenderPlanItem[] = [];
  for (let index = 0; index < messages.length;) {
    const headCustomAnchor = index === 0 && messages[index]?.role === "custom";
    const anchored = isConversationSegmentAnchor(messages, index);
    const partial = index === 0 && historyHasMore && !anchored
      && (headAnchored === false || !headCustomAnchor);
    const firstSourceIndex = anchored || headCustomAnchor ? index + 1 : index;
    let endIndex = index + 1;
    while (endIndex < messages.length && !isConversationSegmentAnchor(messages, endIndex)) endIndex++;
    const finalAssistantIndex = findFinalAssistantIndex(messages, firstSourceIndex, endIndex);
    if (finalAssistantIndex === -1) {
      for (let sourceIndex = index; sourceIndex < endIndex; sourceIndex++) rendered.push(message(sourceIndex));
      index = endIndex;
      continue;
    }
    if (anchored || headCustomAnchor) rendered.push(message(index));

    const sourcePlans = new Map<number, AssistantSourcePlan>();
    const turnContent: AssistantContentBlock[] = [];
    for (let sourceIndex = firstSourceIndex; sourceIndex < endIndex; sourceIndex++) {
      const source = messages[sourceIndex];
      if (source?.role !== "assistant") continue;
      sourcePlans.set(sourceIndex, describeAssistantSource(source));
      if (!partial) for (const block of source.content) turnContent.push(block);
    }

    let children: Array<MessagePlanItem | ThinkingPlanItem> = [];
    let processSources = new Set<number>();
    let toolCallCount = 0;
    let hasError = false;
    let tailKey = "";
    let wrapperRefs: number[] = [];
    const flushRun = () => {
      if (children.length === 0) return;
      if (toolCallCount > 0) {
        // Refs belong to the actual mounted process wrapper, never its folded
        // children. The tail key survives loading an older page into the run.
        for (const child of children) {
          child.refIndex = undefined;
          child.refIndices = undefined;
          if (child.kind === "message") child.attachRef = false;
        }
        rendered.push({
          kind: "process",
          key: tailKey,
          refIndex: wrapperRefs[0],
          refIndices: wrapperRefs.length ? wrapperRefs : undefined,
          ...(partial ? { partial: true } : {}),
          messageCount: processSources.size,
          toolCallCount,
          hasError,
          children,
        });
      } else {
        // A thinking-only run remains a Thinking item even if another run in
        // this segment contains tools. Custom rows retain their own rendering.
        for (const child of children) rendered.push(child);
      }
      children = [];
      processSources = new Set();
      toolCallCount = 0;
      hasError = false;
      tailKey = "";
      wrapperRefs = [];
    };

    for (let sourceIndex = firstSourceIndex; sourceIndex < endIndex; sourceIndex++) {
      const source = messages[sourceIndex]!;
      const entryKey = entryIds[sourceIndex] ?? `unindexed-${sourceIndex}`;
      if (source.role === "custom") {
        children.push(message(sourceIndex, { attachRef: false, keyPrefix: "process" }));
        processSources.add(sourceIndex);
        tailKey = entryKey;
        continue;
      }
      if (source.role === "bashExecution") {
        flushRun();
        rendered.push(message(sourceIndex));
        continue;
      }
      if (source.role !== "assistant") continue;
      const description = sourcePlans.get(sourceIndex)!;
      // Legacy error-only final outputs also own the whole-turn file context.
      const finalOutputGroup = description.finalGroup !== -1 ? description.finalGroup
        : getAssistantErrorMessage(source) ? description.metadataGroup : -1;
      const previousTimestamp = messages[sourceIndex - 1]?.timestamp;
      const duration = source.timestamp && previousTimestamp
        ? Math.round((source.timestamp - previousTimestamp) / 1000) : 0;
      description.groups.forEach((group, groupIndex) => {
        const ownsMetadata = groupIndex === description.metadataGroup;
        const ownsRef = groupIndex === description.refGroup;
        const ordinal = ownsRef ? visibleRefIndexByMessage.get(sourceIndex) : undefined;
        const blockIndex = group.blockIndices[0]!;
        const key = `${entryKey}-${blockIndex}`;
        if (group.kind === "visible") {
          flushRun();
          rendered.push(message(sourceIndex, {
            keyPrefix: `assistant-${blockIndex}`,
            attachRef: ownsRef,
            assistantBlocks: group.blocks,
            assistantBlockIndices: group.blockIndices,
            omitUsage: !ownsMetadata,
            omitStatus: !ownsMetadata,
            showTimestamp: ownsMetadata && timestampEligible.has(sourceIndex),
            turnContent: sourceIndex === finalAssistantIndex && groupIndex === finalOutputGroup && !partial
              ? turnContent : undefined,
          }));
          return;
        }
        tailKey = key;
        processSources.add(sourceIndex);
        if (ordinal !== undefined) wrapperRefs.push(ordinal);
        if (group.kind === "thinking") {
          let thinking = children.at(-1);
          if (thinking?.kind !== "thinking") {
            thinking = { kind: "thinking", key, segments: [] };
            children.push(thinking);
          }
          thinking.key = key;
          if (ordinal !== undefined) {
            thinking.refIndices ??= [];
            thinking.refIndices.push(ordinal);
            thinking.refIndex ??= ordinal;
          }
          group.blocks.forEach((block, offset) => {
            thinking.segments.push({
              block: block as ThinkingContent,
              blockIndex: group.blockIndices[offset]!,
              entryId: entryIds[sourceIndex],
              sessionId,
              messageIndex: sourceIndex,
              duration: duration > 0 ? duration : undefined,
            });
          });
        } else {
          toolCallCount += group.blocks.length;
          hasError ||= Boolean(getAssistantErrorMessage(source));
          children.push(message(sourceIndex, {
            attachRef: ownsRef,
            keyPrefix: `assistant-${blockIndex}`,
            assistantBlocks: group.blocks,
            assistantBlockIndices: group.blockIndices,
            omitUsage: !ownsMetadata,
            omitStatus: !ownsMetadata,
            showTimestamp: ownsMetadata && timestampEligible.has(sourceIndex),
            turnContent: sourceIndex === finalAssistantIndex && groupIndex === finalOutputGroup && !partial
              ? turnContent : undefined,
          }));
        }
      });
      // Empty sources have no visible boundary. Their unused source ordinal
      // stays null rather than splitting an otherwise continuous process run.
      if (description.statusFallback) {
        flushRun();
        rendered.push(message(sourceIndex, {
          keyPrefix: "assistant-status",
          assistantBlocks: [],
          assistantBlockIndices: [],
          omitUsage: false,
          omitStatus: false,
          turnContent: sourceIndex === finalAssistantIndex && source.stopReason === "error" && !partial
            ? turnContent : undefined,
        }));
      }
    }
    flushRun();
    index = endIndex;
  }
  return { items: rendered, lastUserMessageIndex };
}

// Cache all display policies, using explicit raw ordinals whenever available.
// The old three-argument call remains supported for existing consumers.
const assistantOverrideCache = new WeakMap<AssistantMessage, Map<string, AssistantMessage>>();

export function getAssistantMessageOverride(
  message: AssistantMessage,
  blocks: AssistantContentBlock[] | undefined,
  omitUsage: boolean | undefined,
  omitStatus?: boolean,
  blockIndices?: number[],
): AssistantMessage {
  if ((!blocks || blocks === message.content) && !omitUsage && !omitStatus) return message;
  let searchFrom = 0;
  const ordinals = blocks ? blockIndices ?? blocks.map((block) => {
    const index = message.content.indexOf(block, searchFrom);
    searchFrom = index + 1;
    return index;
  }) : undefined;
  // Old consumers may pass cloned blocks with no source ordinals. Such blocks
  // all resolve to -1: caching that key would return a different clone's body.
  const cacheable = blockIndices !== undefined || !ordinals?.includes(-1);
  const key = `${Boolean(omitUsage)}:${Boolean(omitStatus)}:${ordinals?.join(",") ?? "all"}`;
  let overrides = cacheable ? assistantOverrideCache.get(message) : undefined;
  const cached = overrides?.get(key);
  if (cached) return cached;
  const override: AssistantMessage = { ...message, content: blocks ?? message.content };
  if (omitUsage) override.usage = undefined;
  if (omitStatus) {
    override.stopReason = undefined;
    override.errorMessage = undefined;
  }
  if (cacheable) {
    if (!overrides) {
      overrides = new Map();
      assistantOverrideCache.set(message, overrides);
    }
    overrides.set(key, override);
  }
  return override;
}
