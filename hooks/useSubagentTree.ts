"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { sameSubagentTreeSnapshot } from "@/lib/subagent-snapshot";
import type { SubagentLifecycleState, SubagentTreeNode, SubagentTreeResponse, SubagentControlResponse } from "@/lib/api-types";

// ============================================================================
// Root-scoped subagent tree polling and controls.
//
// The browser polls the root API only while the tree is open, a subagent
// session is selected, or the last snapshot contains an active descendant.
// Controls never optimistically mutate lifecycle state; the server response
// decides.
// ============================================================================

export const SUBAGENT_POLL_INTERVAL_MS = 1_500;

const ACTIVE_STATES = new Set<SubagentLifecycleState>(["starting", "queued", "running", "needs_attention"]);

export function shouldPollSubagents(input: {
  treeOpen: boolean;
  childSelected: boolean;
  hasActiveDescendant: boolean;
}): boolean {
  return input.treeOpen || input.childSelected || input.hasActiveDescendant;
}

export function hasActiveDescendant(nodes: SubagentTreeNode[] | undefined): boolean {
  if (!nodes) return false;
  const pending = [nodes];
  while (pending.length) {
    for (const node of pending.pop()!) {
      if (ACTIVE_STATES.has(node.state)) return true;
      if (node.children.length) pending.push(node.children);
    }
  }
  return false;
}

/**
 * Transcript refresh generation: advances only while a descendant is active,
 * plus one final bump when active work settles so the selected child
 * transcript gets a last refresh. Terminal-to-terminal and initial-terminal
 * snapshots leave the generation unchanged.
 */
export function nextTranscriptGeneration(
  previous: SubagentTreeResponse | null,
  next: SubagentTreeResponse | null,
  current: number,
): number {
  if (!next) return current;
  const wasActive = previous ? hasActiveDescendant(previous.nodes) : false;
  const isActive = hasActiveDescendant(next.nodes);
  return isActive || (wasActive && !isActive) ? current + 1 : current;
}

interface ControlErrorBody {
  error?: string;
}

interface TreeState {
  rootId: string | null;
  data: SubagentTreeResponse | null;
  loading: boolean;
  stale: boolean;
  error: string | null;
  transcriptRefreshGeneration: number;
}

function emptyState(rootId: string | null): TreeState {
  return { rootId, data: null, loading: false, stale: false, error: null, transcriptRefreshGeneration: 0 };
}

export function useSubagentTree(input: {
  rootId: string | null;
  treeOpen: boolean;
  childSelected: boolean;
}): {
  data: SubagentTreeResponse | null;
  loading: boolean;
  stale: boolean;
  error: string | null;
  transcriptRefreshGeneration: number;
  refresh(): Promise<void>;
  control(action: "steer" | "interrupt", childSessionId: string, message?: string): Promise<void>;
} {
  const { rootId, treeOpen, childSelected } = input;
  const [state, setState] = useState<TreeState>(() => emptyState(rootId));
  const stateRef = useRef(state);
  const dataRef = useRef<SubagentTreeResponse | null>(null);
  // The latest received packet is private: polledAt is not a UI publication.
  const receivedSnapshotRef = useRef<SubagentTreeResponse | null>(null);
  const rootRef = useRef(rootId);
  const epochRef = useRef(0);
  const mountedRef = useRef(false);
  const sequenceRef = useRef(0);
  const publishedSequenceRef = useRef(0);
  const inFlightRef = useRef<{ promise: Promise<void> } | null>(null);

  // Do not even schedule a React update for an identical idle background poll.
  // Keep this ref authoritative between packets, not dependent on render timing.
  const publish = useCallback((patch: Partial<TreeState>): void => {
    const previous = stateRef.current;
    const next = { ...previous, ...patch };
    if (next.rootId === previous.rootId && next.data === previous.data &&
        next.loading === previous.loading && next.stale === previous.stale &&
        next.error === previous.error &&
        next.transcriptRefreshGeneration === previous.transcriptRefreshGeneration) return;
    stateRef.current = next;
    setState(next);
  }, []);

  // GET and POST successes use exactly the same publication policy. Generation
  // advances on every active packet and the final terminal packet, even if the
  // business snapshot is reused. Its polledAt remains the last published value.
  const adoptSnapshot = useCallback((tree: SubagentTreeResponse, sequence: number): void => {
    const transcriptRefreshGeneration = nextTranscriptGeneration(
      dataRef.current, tree, stateRef.current.transcriptRefreshGeneration,
    );
    const data = sameSubagentTreeSnapshot(dataRef.current, tree) ? dataRef.current : tree;
    receivedSnapshotRef.current = tree;
    dataRef.current = data;
    publishedSequenceRef.current = sequence;
    publish({ data, transcriptRefreshGeneration, stale: false, error: null });
  }, [publish]);

  const requestRefresh = useCallback(async (foreground: boolean): Promise<void> => {
    if (!mountedRef.current || !rootId || rootRef.current !== rootId) return;
    // A manual refresh joining a background GET still gets foreground feedback.
    if (foreground) publish({ loading: true });
    if (inFlightRef.current) return inFlightRef.current.promise;
    const epoch = epochRef.current;
    const sequence = ++sequenceRef.current;
    const isRootCurrent = () => epoch === epochRef.current && rootId === rootRef.current;
    const isCurrent = () => isRootCurrent() && sequence >= publishedSequenceRef.current;
    // Register ownership before fetch, including the synchronous-throw case.
    const request = { promise: Promise.resolve() };
    inFlightRef.current = request;
    request.promise = (async () => {
      try {
        const response = await fetch(`/api/agent/${encodeURIComponent(rootId)}/subagents`, {
          cache: "no-store",
        });
        if (!isCurrent()) return;
        if (response.status === 504) {
          const body = await response.json().catch(() => ({})) as {
            fallback?: SubagentTreeResponse;
            busy?: boolean;
          };
          if (!isCurrent()) return;
          const fallback = body.fallback ?? null;
          const busy = body.busy === true;
          // Timeout packets are not successes: seed a durable fallback only
          // when empty and do not advance transcript generation.
          if (!dataRef.current && fallback) {
            dataRef.current = fallback;
            receivedSnapshotRef.current = fallback;
            publishedSequenceRef.current = sequence;
            publish({ data: fallback });
          }
          publish({ stale: !busy, error: busy ? null : "subagent status timeout" });
          return;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const tree = await response.json() as SubagentTreeResponse;
        if (!isCurrent()) return;
        adoptSnapshot(tree, sequence);
      } catch (refreshError) {
        if (!isCurrent()) return;
        publish({ stale: true, error: refreshError instanceof Error ? refreshError.message : String(refreshError) });
      } finally {
        // A newer POST can supersede this GET, but must not strand its spinner.
        if (inFlightRef.current === request) {
          inFlightRef.current = null;
          if (isRootCurrent()) publish({ loading: false });
        }
      }
    })();
    return request.promise;
  }, [rootId, publish, adoptSnapshot]);

  // Public/manual refresh always retains the foreground contract.
  const refresh = useCallback((): Promise<void> => requestRefresh(true), [requestRefresh]);

  // Mask old-root state during render as well as invalidating asynchronous work
  // in the effect. Cleanup invalidates requests on unmount/StrictMode remount.
  const visible = state.rootId === rootId ? state : {
    ...emptyState(rootId), transcriptRefreshGeneration: state.transcriptRefreshGeneration,
  };
  const pollEligible = shouldPollSubagents({
    treeOpen,
    childSelected,
    hasActiveDescendant: hasActiveDescendant(visible.data?.nodes),
  });

  useLayoutEffect(() => {
    // Async ownership follows committed roots. A suspended/aborted render of a
    // different root must not invalidate requests belonging to the visible one.
    const reconnecting = epochRef.current > 0 && stateRef.current.rootId === rootId;
    epochRef.current += 1;
    rootRef.current = rootId;
    mountedRef.current = true;
    inFlightRef.current = null;
    if (stateRef.current.rootId !== rootId) {
      dataRef.current = null;
      receivedSnapshotRef.current = null;
      publishedSequenceRef.current = 0;
      publish({ ...emptyState(rootId), transcriptRefreshGeneration: stateRef.current.transcriptRefreshGeneration });
    }
    // Suspense reconnects layout effects without replaying unchanged passive
    // effects. Keep this root's snapshot/active eligibility and replace any
    // invalidated request; an empty snapshot or pending foreground retains loading.
    if (reconnecting && rootId) {
      void requestRefresh(!dataRef.current || stateRef.current.loading);
    }
    return () => {
      epochRef.current += 1;
      mountedRef.current = false;
      inFlightRef.current = null;
      // Retain same-root snapshots across a hide/reveal. True unmounts release
      // these refs with the hook, and a different committed root clears them above.
    };
  }, [rootId, publish, requestRefresh]);

  // Immediate refresh on root change, independent of polling eligibility.
  useEffect(() => {
    if (rootId) void refresh();
  }, [rootId, refresh]);

  useEffect(() => {
    if (!rootId || !pollEligible) return;
    const timer = setInterval(() => {
      void requestRefresh(false);
    }, SUBAGENT_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [rootId, pollEligible, requestRefresh]);

  const control = useCallback(async (
    action: "steer" | "interrupt",
    childSessionId: string,
    message?: string,
  ): Promise<void> => {
    if (!rootId) throw new Error("No subagent root session");
    if (!mountedRef.current || rootRef.current !== rootId) return;
    const epoch = epochRef.current;
    const isRootCurrent = () => epoch === epochRef.current && rootId === rootRef.current;
    const response = await fetch(`/api/agent/${encodeURIComponent(rootId)}/subagents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        childSessionId,
        action,
        ...(message !== undefined ? { message } : {}),
      }),
    });
    const body = await response.json().catch(() => ({})) as ControlErrorBody;
    if (!response.ok || body.error) {
      throw new Error(body.error ?? `HTTP ${response.status}`);
    }
    if (!isRootCurrent()) return;
    // The server response is authoritative; never mutate lifecycle locally.
    const controlBody = body as SubagentControlResponse;
    // Fence at acknowledgement time: GETs may have begun while the command was
    // pending and still describe its pre-control state. A valid POST snapshot
    // remains authoritative even when one of those GETs arrived first.
    const sequence = ++sequenceRef.current;
    if (controlBody.data.tree) {
      adoptSnapshot(controlBody.data.tree, sequence);
    } else {
      publishedSequenceRef.current = sequence;
      // A legacy no-tree acknowledgement needs a GET started after the control,
      // not a coalesced older poll. Its old owner cannot clear the new spinner.
      inFlightRef.current = null;
      await refresh();
    }
  }, [rootId, refresh, adoptSnapshot]);

  return {
    data: visible.data,
    loading: visible.loading,
    stale: visible.stale,
    error: visible.error,
    transcriptRefreshGeneration: visible.transcriptRefreshGeneration,
    refresh,
    control,
  };
}
