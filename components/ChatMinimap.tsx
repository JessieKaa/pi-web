"use client";

import { memo, useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo, type RefObject } from "react";
import ReactMarkdown, { type Options as ReactMarkdownOptions } from "react-markdown";
import rehypeKatex from "rehype-katex";
import {
  markdownPreviewRemarkPlugins,
  normalizeDisplayMath,
} from "@/lib/markdown";
import { useI18n } from "@/hooks/useI18n";
import { splitFinalAssistantBlocks } from "@/lib/message-display";
import type { AgentMessage, AssistantMessage, TextContent, UserMessage } from "@/lib/types";
import styles from "./ChatMinimap.module.css";
import { getConnectedMessageElement, getNavigationTarget, getSourceOrdinal, sameNavigationRefs, type NavigationSource } from "./chat-navigation";

interface Props {
  messages: AgentMessage[];
  entryIds?: string[];
  streamingMessage: Partial<AgentMessage> | null;
  scrollContainer: RefObject<HTMLDivElement | null>;
  messageRefs: RefObject<(HTMLDivElement | null)[]>;
  onRevealHistory: () => void;
  /** Stable owner plan and reveal window; neither changes on ordinary live deltas. */
  refRevision?: object;
  windowRevision?: number;
}

const MINIMAP_WIDTH = 36;
const MAX_NODE_GAP = 50;
const MINIMAP_PADDING = 12;
const PREVIEW_HIDE_DELAY = 250;
const NAVIGATION_ACTIVE_LOCK_MS = 1600;

interface AssistantPreview {
  markdown: string;
  sourceMessage: AgentMessage | Partial<AgentMessage>;
  sourceEntryId?: string;
}

interface TurnInfo {
  userMessage: UserMessage;
  userEntryId?: string;
  userPreview: string;
  userOrdinal: number;
  assistantPreviews: AssistantPreview[];
  scrollTop: number | null;
}

interface NavigationRequest {
  userMessage: UserMessage;
  userEntryId?: string;
  source: NavigationSource;
  sourceEntryId?: string;
  headingIndex?: number;
  behavior: ScrollBehavior;
}

interface NodeInfo {
  topRatio: number;
  targetTurn: TurnInfo;
  index: number;
}

function getUserPreview(message: UserMessage): string {
  if (typeof message.content === "string") return message.content.trim();
  return message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

export function getAssistantAnswerMarkdown(message: AgentMessage | Partial<AgentMessage>): string {
  if (message.role !== "assistant") return "";
  const { answerBlocks } = splitFinalAssistantBlocks(message as AssistantMessage);
  return answerBlocks
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n\n")
    .trim();
}

function PreviewHeading({
  level,
  children,
  headingIndex,
  onClick,
}: {
  level: 1 | 2 | 3;
  children: React.ReactNode;
  headingIndex: number | null;
  onClick?: (headingIndex: number) => void;
}) {
  return (
    <button
      type="button"
      className={styles.heading}
      data-level={level}
      data-preview-heading-index={headingIndex ?? undefined}
      disabled={headingIndex === null || !onClick}
      onClick={(event) => {
        event.stopPropagation();
        if (headingIndex !== null) onClick?.(headingIndex);
      }}
    >
      {children}
    </button>
  );
}

interface PreviewAstNode {
  type?: string;
  depth?: number;
  data?: {
    hProperties?: Record<string, unknown>;
  };
}

function remarkPreviewOutline() {
  return (tree: { children?: PreviewAstNode[] }) => {
    if (!Array.isArray(tree.children)) return;
    const headings = tree.children.filter((node) => (
      node.type === "heading" && typeof node.depth === "number" && node.depth <= 3
    ));
    if (headings.length > 0) {
      headings.forEach((node, headingIndex) => {
        node.data = {
          ...node.data,
          hProperties: {
            ...node.data?.hProperties,
            "data-preview-heading-index": headingIndex,
          },
        };
      });
      tree.children = headings;
      return;
    }
    const firstParagraph = tree.children.find((node) => node.type === "paragraph");
    tree.children = firstParagraph ? [firstParagraph] : [];
  };
}

const previewRemarkPlugins = [
  ...(markdownPreviewRemarkPlugins ?? []),
  remarkPreviewOutline,
];
const previewRehypePlugins: ReactMarkdownOptions["rehypePlugins"] = [
  [rehypeKatex, { throwOnError: false, strict: false }],
];

function getPreviewHeadingIndex(node: unknown): number | null {
  const properties = (node as { properties?: Record<string, unknown> } | undefined)?.properties;
  const value = properties?.dataPreviewHeadingIndex ?? properties?.["data-preview-heading-index"];
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}

export const AssistantOutline = memo(function AssistantOutline({
  markdown,
  onHeadingClick,
  onAnswerClick,
}: {
  markdown: string;
  onHeadingClick?: (headingIndex: number) => void;
  onAnswerClick?: () => void;
}) {
  const normalizedMarkdown = useMemo(() => normalizeDisplayMath(markdown), [markdown]);
  if (!markdown) return null;
  return (
    <div className={styles.outline}>
      <ReactMarkdown
        remarkPlugins={previewRemarkPlugins}
        rehypePlugins={previewRehypePlugins}
        components={{
          h1: ({ children, node }) => <PreviewHeading level={1} headingIndex={getPreviewHeadingIndex(node)} onClick={onHeadingClick}>{children}</PreviewHeading>,
          h2: ({ children, node }) => <PreviewHeading level={2} headingIndex={getPreviewHeadingIndex(node)} onClick={onHeadingClick}>{children}</PreviewHeading>,
          h3: ({ children, node }) => <PreviewHeading level={3} headingIndex={getPreviewHeadingIndex(node)} onClick={onHeadingClick}>{children}</PreviewHeading>,
          h4: () => null,
          h5: () => null,
          h6: () => null,
          p: ({ children }) => (
            <button
              type="button"
              className={styles.paragraph}
              onClick={onAnswerClick}
            >
              {children}
            </button>
          ),
          blockquote: () => null,
          ul: () => null,
          ol: () => null,
          pre: () => null,
          table: () => null,
          hr: () => null,
          a: ({ children }) => <>{children}</>,
          code: ({ children }) => <>{children}</>,
        }}
      >
        {normalizedMarkdown}
      </ReactMarkdown>
    </div>
  );
});

function createTurnNodes(turns: TurnInfo[]): NodeInfo[] {
  return turns.map((turn, index) => ({
    topRatio: 0,
    targetTurn: turn,
    index,
  }));
}

interface NodeLayout {
  nodes: NodeInfo[];
  gap: number;
  fillsHeight: boolean;
}

function layoutNodes(allNodes: NodeInfo[], minimapHeight: number): NodeLayout {
  if (allNodes.length === 0) {
    return { nodes: [], gap: MAX_NODE_GAP, fillsHeight: false };
  }

  const height = Math.max(1, minimapHeight);
  const usableHeight = Math.max(0, height - MINIMAP_PADDING * 2);
  if (allNodes.length === 1) {
    return {
      nodes: [{ ...allNodes[0], topRatio: MINIMAP_PADDING / height }],
      gap: MAX_NODE_GAP,
      fillsHeight: false,
    };
  }

  const naturalGap = usableHeight / (allNodes.length - 1);
  const gap = Math.min(MAX_NODE_GAP, naturalGap);
  return {
    nodes: allNodes.map((node, index) => ({
      ...node,
      topRatio: (MINIMAP_PADDING + index * gap) / height,
    })),
    gap,
    fillsHeight: naturalGap <= MAX_NODE_GAP,
  };
}

export function ChatMinimap({
  messages,
  entryIds,
  streamingMessage,
  scrollContainer,
  messageRefs,
  onRevealHistory,
  refRevision,
  windowRevision,
}: Props) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  const [measuredNodes, setMeasuredNodes] = useState<NodeInfo[]>([]);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [minimapHeight, setMinimapHeight] = useState(600);
  const [minimapHovered, setMinimapHovered] = useState(false);
  const [mouseYRatio, setMouseYRatio] = useState<number | null>(null);
  const draggingRef = useRef(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const allNodesRef = useRef<NodeInfo[]>([]);
  const nodeLayoutRef = useRef<NodeLayout>({
    nodes: [],
    gap: MAX_NODE_GAP,
    fillsHeight: false,
  });
  const previewBoxRef = useRef<HTMLDivElement>(null);
  const previewItemRefs = useRef(new Map<number, HTMLDivElement>());
  const previewHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeNodeLockRef = useRef<{
    index: number; until: number; userMessage: UserMessage; userEntryId?: string;
  } | null>(null);
  const pendingNavigationRef = useRef<NavigationRequest | null>(null);

  // Descriptions are transcript-local and independent of geometry/live deltas.
  const historyTurns = useMemo(() => {
    const turns: TurnInfo[] = [];
    let ordinal = 0;
    let currentTurn: TurnInfo | null = null;
    for (const [index, message] of messages.entries()) {
      if (message.role !== "user" && message.role !== "assistant") continue;
      const userOrdinal = ordinal++;
      if (message.role === "user") {
        currentTurn = {
          userMessage: message as UserMessage,
          userEntryId: entryIds?.[index],
          userPreview: getUserPreview(message as UserMessage),
          userOrdinal,
          assistantPreviews: [],
          scrollTop: null,
        };
        turns.push(currentTurn);
      } else if (currentTurn) {
        const markdown = getAssistantAnswerMarkdown(message);
        if (markdown) currentTurn.assistantPreviews.push({
          markdown, sourceMessage: message, sourceEntryId: entryIds?.[index],
        });
      }
    }
    return turns;
  }, [messages, entryIds]);
  const historyTurnsRef = useRef(historyTurns);
  historyTurnsRef.current = historyTurns;
  const livePreview = useMemo(() => {
    if (!streamingMessage) return null;
    const markdown = getAssistantAnswerMarkdown(streamingMessage);
    return markdown ? { markdown, sourceMessage: streamingMessage } : null;
  }, [streamingMessage]);
  const allNodes = useMemo(() => {
    if (!livePreview || measuredNodes.length === 0) return measuredNodes;
    const last = measuredNodes[measuredNodes.length - 1];
    return [...measuredNodes.slice(0, -1), {
      ...last,
      targetTurn: {
        ...last.targetTurn,
        assistantPreviews: [...last.targetTurn.assistantPreviews, livePreview],
      },
    }];
  }, [measuredNodes, livePreview]);
  allNodesRef.current = allNodes;

  // Only materialize navigation sources on navigation/measurement, not each delta.
  const sourcesRef = useRef({ messages, streamingMessage });
  sourcesRef.current = { messages, streamingMessage };
  const getNavigationSources = useCallback(() => {
    const { messages, streamingMessage } = sourcesRef.current;
    return streamingMessage ? [...messages, streamingMessage] : messages;
  }, []);
  const entryIdsRef = useRef(entryIds);
  entryIdsRef.current = entryIds;
  const hasStreamingMessage = Boolean(streamingMessage);

  const nodeLayout = useMemo(
    () => layoutNodes(allNodes, minimapHeight),
    [allNodes, minimapHeight],
  );
  const { nodes: positionedNodes, gap: nodeGap } = nodeLayout;
  nodeLayoutRef.current = nodeLayout;

  const lockActiveNode = useCallback((node: NodeInfo) => {
    activeNodeLockRef.current = {
      index: node.index,
      until: Date.now() + NAVIGATION_ACTIVE_LOCK_MS,
      userMessage: node.targetTurn.userMessage,
      userEntryId: node.targetTurn.userEntryId,
    };
    setActiveIndex(node.index);
  }, []);

  const syncActiveNode = useCallback((scrollEl: HTMLDivElement, nextNodes: NodeInfo[]) => {
    const activeLock = activeNodeLockRef.current;
    if (activeLock && Date.now() < activeLock.until) {
      const lockedNode = nextNodes.find((node) => activeLock.userEntryId === undefined
        ? node.targetTurn.userMessage === activeLock.userMessage
        : node.targetTurn.userEntryId === activeLock.userEntryId);
      if (lockedNode) {
        activeLock.index = lockedNode.index;
        setActiveIndex(lockedNode.index);
        return;
      }
    }
    activeNodeLockRef.current = null;

    const measuredNodes = nextNodes.filter((node) => node.targetTurn.scrollTop !== null);
    if (measuredNodes.length === 0) {
      setActiveIndex(null);
      return;
    }
    const focusTop = scrollEl.scrollTop + scrollEl.clientHeight * 0.3;
    const nextActiveNode = measuredNodes.reduce((bestNode, node) => (
      Math.abs((node.targetTurn.scrollTop ?? 0) - focusTop)
        < Math.abs((bestNode.targetTurn.scrollTop ?? 0) - focusTop)
        ? node
        : bestNode
    ), measuredNodes[0]);
    setActiveIndex(nextActiveNode.index);
  }, []);

  const updateScroll = useCallback(() => {
    const scrollEl = scrollContainer.current;
    if (!scrollEl) return;
    const scrollable = scrollEl.scrollHeight - scrollEl.clientHeight;
    const currentNodes = allNodesRef.current;
    setVisible(scrollable > 20);
    syncActiveNode(scrollEl, currentNodes);
  }, [scrollContainer, syncActiveNode]);

  const performNavigation = useCallback((request: NavigationRequest, nodes = allNodesRef.current): boolean => {
    const scrollEl = scrollContainer.current;
    const target = getConnectedMessageElement(getNavigationSources(), messageRefs.current, request.source, request.sourceEntryId, entryIdsRef.current);
    if (!scrollEl || !target) return false;
    const element = getNavigationTarget(target.element, target.ordinal, request.headingIndex);
    const node = nodes.find((candidate) => request.userEntryId === undefined
      ? candidate.targetTurn.userMessage === request.userMessage
      : candidate.targetTurn.userEntryId === request.userEntryId);
    if (node) lockActiveNode(node);
    const targetTop = element.getBoundingClientRect().top
      - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop;
    scrollEl.scrollTo({ top: Math.max(0, targetTop - scrollEl.clientHeight * 0.3), behavior: request.behavior });
    return true;
  }, [getNavigationSources, lockActiveNode, messageRefs, scrollContainer]);

  const measureThrottleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const measureNodes = useCallback(() => {
    if (measureThrottleRef.current) return;
    measureThrottleRef.current = setTimeout(() => {
      measureThrottleRef.current = null;
      const scrollEl = scrollContainer.current;
      const minimapEl = containerRef.current;
      if (!scrollEl) return;

      const refs = messageRefs.current;
      const containerRect = scrollEl.getBoundingClientRect();
      const turns = historyTurnsRef.current.map((turn) => {
        const refElement = refs[turn.userOrdinal];
        const element = refElement?.isConnected ? refElement : null;
        const rect = element?.getBoundingClientRect();
        return {
          ...turn,
          scrollTop: rect ? rect.top - containerRect.top + scrollEl.scrollTop : null,
        };
      });

      const nextNodes = createTurnNodes(turns);
      if (minimapEl) setMinimapHeight(minimapEl.clientHeight);
      setMeasuredNodes(nextNodes);
      setVisible(scrollEl.scrollHeight - scrollEl.clientHeight > 20);
      syncActiveNode(scrollEl, nextNodes);

      const pendingNavigation = pendingNavigationRef.current;
      if (pendingNavigation && (
        performNavigation(pendingNavigation, nextNodes)
        || getSourceOrdinal(getNavigationSources(), pendingNavigation.source, pendingNavigation.sourceEntryId, entryIdsRef.current) === null
      )) {
        // A replaced live source or a different session must not leave a stale
        // request waiting to navigate an unrelated future ref.
        pendingNavigationRef.current = null;
      }
    }, 150);
  }, [getNavigationSources, messageRefs, performNavigation, scrollContainer, syncActiveNode]);

  useEffect(() => {
    const el = scrollContainer.current;
    if (!el) return;
    el.addEventListener("scroll", updateScroll, { passive: true });
    return () => el.removeEventListener("scroll", updateScroll);
  }, [scrollContainer, updateScroll]);

  useEffect(() => {
    const el = scrollContainer.current;
    if (!el) return;
    const syncLayout = () => {
      measureNodes();
      updateScroll();
    };
    const ro = new ResizeObserver(syncLayout);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    syncLayout();
    return () => {
      ro.disconnect();
      if (measureThrottleRef.current) {
        clearTimeout(measureThrottleRef.current);
        measureThrottleRef.current = null;
      }
    };
  }, [measureNodes, scrollContainer, updateScroll]);

  const committedTargetsRef = useRef<{
    messages: typeof messages;
    entryIds: typeof entryIds;
    elements: (HTMLDivElement | null)[];
    minimap: HTMLDivElement | null;
  } | null>(null);
  useLayoutEffect(() => {
    const previous = committedTargetsRef.current;
    const elements = messageRefs.current.map((element) => element?.isConnected ? element : null);
    const minimap = containerRef.current;
    if (previous?.messages === messages && previous.entryIds === entryIds && previous.minimap === minimap
      && sameNavigationRefs(previous.elements, elements)) return;
    committedTargetsRef.current = { messages, entryIds, elements, minimap };
    measureNodes();
    updateScroll();
  // Owner revisions cover same-height replacements and reveal commits. Legacy
  // callers still recheck on transcript/entry identity or live presence changes.
  }, [messages, entryIds, hasStreamingMessage, refRevision, windowRevision, visible,
    messageRefs, measureNodes, updateScroll]);

  const navigate = useCallback((request: NavigationRequest) => {
    // Never trust a cached element or scrollTop: refs may have moved parents or
    // been replaced without changing message count or ResizeObserver height.
    if (performNavigation(request)) {
      pendingNavigationRef.current = null;
      return;
    }
    pendingNavigationRef.current = request;
    onRevealHistory();
    measureNodes();
  }, [measureNodes, onRevealHistory, performNavigation]);

  const scrollToNode = useCallback((node: NodeInfo, behavior: ScrollBehavior) => {
    navigate({
      userMessage: node.targetTurn.userMessage, userEntryId: node.targetTurn.userEntryId,
      source: node.targetTurn.userMessage, sourceEntryId: node.targetTurn.userEntryId, behavior,
    });
  }, [navigate]);

  const scrollToAssistant = useCallback((node: NodeInfo, assistantIndex: number) => {
    const assistant = node.targetTurn.assistantPreviews[assistantIndex];
    if (!assistant) return;
    navigate({
      userMessage: node.targetTurn.userMessage, userEntryId: node.targetTurn.userEntryId,
      source: assistant.sourceMessage, sourceEntryId: assistant.sourceEntryId, behavior: "smooth",
    });
  }, [navigate]);

  const findNearestNode = useCallback((ratio: number): NodeInfo | null => {
    const { nodes, gap, fillsHeight } = nodeLayoutRef.current;
    const height = containerRef.current?.clientHeight ?? 0;
    if (nodes.length === 0 || height <= 0) return null;

    const pointerY = Math.max(0, Math.min(height, ratio * height));
    const firstNodeY = nodes[0].topRatio * height;
    const rawIndex = gap > 0 ? Math.round((pointerY - firstNodeY) / gap) : 0;
    const nodeIndex = Math.max(0, Math.min(nodes.length - 1, rawIndex));
    const nearestNode = nodes[nodeIndex];

    if (!fillsHeight) {
      const nodeY = nearestNode.topRatio * height;
      const hitRadius = Math.max(10, gap / 2);
      if (Math.abs(pointerY - nodeY) > hitRadius) return null;
    }
    return nearestNode;
  }, []);

  const scrollToHeading = useCallback((
    node: NodeInfo,
    assistantIndex: number,
    headingIndex: number,
  ) => {
    const assistant = node.targetTurn.assistantPreviews[assistantIndex];
    if (!assistant) return;
    navigate({
      userMessage: node.targetTurn.userMessage,
      userEntryId: node.targetTurn.userEntryId,
      source: assistant.sourceMessage,
      sourceEntryId: assistant.sourceEntryId,
      headingIndex,
      behavior: "smooth",
    });
  }, [navigate]);

  const cancelPreviewHide = useCallback(() => {
    if (!previewHideTimerRef.current) return;
    clearTimeout(previewHideTimerRef.current);
    previewHideTimerRef.current = null;
  }, []);

  const showPreview = useCallback(() => {
    cancelPreviewHide();
    setMinimapHovered(true);
  }, [cancelPreviewHide]);

  const schedulePreviewHide = useCallback(() => {
    cancelPreviewHide();
    previewHideTimerRef.current = setTimeout(() => {
      previewHideTimerRef.current = null;
      setMinimapHovered(false);
      setMouseYRatio(null);
    }, PREVIEW_HIDE_DELAY);
  }, [cancelPreviewHide]);

  useEffect(() => () => cancelPreviewHide(), [cancelPreviewHide]);

  const handleMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!visible) return;

    draggingRef.current = true;
    showPreview();
    const rect = event.currentTarget.getBoundingClientRect();
    const pointerRatio = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    setMouseYRatio(pointerRatio);
    const jumpToPointer = (clientY: number, behavior: ScrollBehavior) => {
      const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
      const node = findNearestNode(ratio);
      if (node) {
        scrollToNode(node, behavior);
      }
    };

    jumpToPointer(event.clientY, "smooth");
    const onMove = (moveEvent: MouseEvent) => {
      if (!draggingRef.current) return;
      jumpToPointer(moveEvent.clientY, "auto");
    };
    const onUp = () => {
      draggingRef.current = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [findNearestNode, scrollToNode, showPreview, visible]);

  const nearestNode = mouseYRatio === null ? null : findNearestNode(mouseYRatio);
  const nearestNodeIndex = nearestNode?.index ?? null;

  useEffect(() => {
    if (!minimapHovered || nearestNodeIndex === null) return;
    const previewBox = previewBoxRef.current;
    const previewItem = previewItemRefs.current.get(nearestNodeIndex);
    if (!previewBox || !previewItem) return;
    const targetTop = previewItem.offsetTop
      - (previewBox.clientHeight - previewItem.offsetHeight) / 2;
    previewBox.scrollTop = Math.max(0, targetTop);
  }, [allNodes, minimapHovered, nearestNodeIndex]);

  if (!visible) return null;

  const lastNodeTop = positionedNodes.length > 0
    ? positionedNodes[positionedNodes.length - 1].topRatio * minimapHeight
    : MINIMAP_PADDING;
  const railHeight = Math.max(1, lastNodeTop - MINIMAP_PADDING);

  return (
    <div
      ref={containerRef}
      onMouseDown={handleMouseDown}
      onMouseEnter={showPreview}
      onMouseLeave={schedulePreviewHide}
      onMouseMove={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        setMouseYRatio((event.clientY - rect.top) / rect.height);
      }}
      style={{
        width: MINIMAP_WIDTH,
        flexShrink: 0,
        position: "relative",
        cursor: "pointer",
        userSelect: "none",
        borderLeft: "1px solid var(--border)",
        background: "var(--bg-panel)",
        overflow: "visible",
      }}
    >
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: MINIMAP_PADDING,
          height: railHeight,
          width: 1,
          background: "var(--border)",
          transform: "translateX(-50%)",
          zIndex: 0,
        }}
      />

      {positionedNodes.map((node) => {
        const isNearest = minimapHovered && nearestNode?.index === node.index;
        const isActive = activeIndex === node.index;

        return (
          <div
            key={node.index}
            data-minimap-node-index={node.index}
            data-minimap-node-active={isActive ? "" : undefined}
            style={{
              position: "absolute",
              top: `${node.topRatio * 100}%`,
              transform: "translateY(-50%)",
              left: 0,
              right: 0,
              height: Math.max(1, nodeGap),
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              pointerEvents: "none",
              zIndex: 2,
            }}
          >
            <div
              style={{
                width: 8,
                height: 8,
                borderRadius: 2,
                background: isActive ? "rgba(128,128,128,0.42)" : "rgba(128,128,128,0.16)",
                border: `1.5px solid ${isActive ? "rgba(128,128,128,0.95)" : "rgba(128,128,128,0.58)"}`,
                boxShadow: isActive ? "0 0 0 2px var(--bg-panel)" : "none",
                transition: "transform 0.1s, background 0.1s",
                transform: isNearest ? "scale(1.25)" : "scale(1)",
              }}
            />
          </div>
        );
      })}

      {minimapHovered && allNodes.length > 0 && (
        <div
          ref={previewBoxRef}
          className={styles.preview}
          data-minimap-preview-box=""
          onMouseEnter={showPreview}
          onMouseDown={(event) => event.stopPropagation()}
          onMouseMove={(event) => event.stopPropagation()}
        >
          {allNodes.map((node) => {
            const isLocated = nearestNodeIndex === node.index;
            return (
              <div
                key={node.index}
                ref={(element) => {
                  if (element) previewItemRefs.current.set(node.index, element);
                  else previewItemRefs.current.delete(node.index);
                }}
                className={styles.turn}
                data-minimap-preview-index={node.index}
                data-located={isLocated ? "true" : undefined}
              >
                <span className={styles.number} aria-hidden="true">
                  {String(node.index + 1).padStart(2, "0")}
                </span>
                <div className={styles.content}>
                  <button
                    type="button"
                    className={styles.user}
                    data-minimap-preview-user={node.index}
                    onClick={() => {
                      scrollToNode(node, "smooth");
                    }}
                  >
                    <span className={styles.userText}>
                      {node.targetTurn.userPreview}
                    </span>
                  </button>

                  {node.targetTurn.assistantPreviews.map((assistant, assistantIndex) => (
                    <div
                      key={assistantIndex}
                      className={styles.assistant}
                    >
                      <button
                        type="button"
                        className={styles.assistantJump}
                        data-minimap-preview-assistant={`${node.index}-${assistantIndex}`}
                        onClick={() => scrollToAssistant(node, assistantIndex)}
                        aria-label={t("chat.locateAssistant")}
                        title={t("chat.locateAssistant")}
                      >
                        A
                      </button>
                      <AssistantOutline
                        markdown={assistant.markdown}
                        onAnswerClick={() => scrollToAssistant(node, assistantIndex)}
                        onHeadingClick={(headingIndex) => (
                          scrollToHeading(node, assistantIndex, headingIndex)
                        )}
                      />
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}


