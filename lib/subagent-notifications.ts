/**
 * Subagent completion notification coordinator.
 *
 * Background subagent completions no longer enter the SDK the moment they land.
 * They are held in a per-parent pending queue until the parent session is ready
 * (no prompt in flight, no active agent run, idle inner session), at which point
 * all unclaimed completions are delivered as ONE batched custom message.
 *
 * Semantics (see the v4 plan):
 * - Filtering happens at flush time, not at enqueue time, so a result collected
 *   through get_subagent_result before the flush produces zero messages.
 * - Claim-at-invocation: the moment the batched sendCustomMessage is invoked,
 *   every member is written to the permanent claim set. A rejection afterwards is
 *   logged and never retried (at-most-once); the result stays readable through
 *   get_subagent_result. Failures before invocation keep the items pending.
 * - The check-then-send sequence is one synchronous block: no extension-initiated
 *   run can interleave between the readiness check and the send invocation.
 * - Parents in the deletion set are never flushed and never reopened.
 */

import { SUBAGENT_REPORT_PREFIX, subagentResultKey } from "./subagent-runtime";
import { subagentFinalText, subagentToolDetails } from "./subagent-extension";
import type { SubagentRunInfo } from "./subagents";

export interface SubagentNotificationWrapper {
  isAlive(): boolean;
  getPromptInFlight(): number;
  onEvent(listener: (event: { type: string }) => void): () => void;
  inner: {
    isIdle: boolean;
    sendCustomMessage(
      message: { customType: string; content: string; display: boolean; details?: unknown },
      options: { deliverAs: "followUp"; triggerTurn: true },
    ): Promise<void>;
  };
}

export interface SubagentNotificationDeps {
  getSession(sessionId: string): SubagentNotificationWrapper | undefined;
  resolveSessionPath(sessionId: string): Promise<string | null>;
  reopenSession(sessionId: string, filePath: string): Promise<SubagentNotificationWrapper>;
  isResultClaimed(run: SubagentRunInfo): boolean;
  claimResult(run: SubagentRunInfo): void;
  isSessionDeleting(sessionId: string): boolean;
}

interface ParentNotificationState {
  pending: Map<string, SubagentRunInfo>;
  deps: SubagentNotificationDeps;
  flushTimer: ReturnType<typeof setTimeout> | null;
  unsubscribe: (() => void) | null;
  subscribedWrapper: SubagentNotificationWrapper | null;
  /** An agent_start was seen without a subsequent agent_settled. */
  agentBusy: boolean;
  flushing: boolean;
}

declare global {
  // HMR-stable process-wide registries, same pattern as __piSubagentResultClaims.
  var __piSubagentNotifications: Map<string, ParentNotificationState> | undefined;
  var __piDeletingSessions: Set<string> | undefined;
}

function getNotificationStates(): Map<string, ParentNotificationState> {
  if (!globalThis.__piSubagentNotifications) globalThis.__piSubagentNotifications = new Map();
  return globalThis.__piSubagentNotifications;
}

function getDeletingSessions(): Set<string> {
  if (!globalThis.__piDeletingSessions) globalThis.__piDeletingSessions = new Set();
  return globalThis.__piDeletingSessions;
}

export function markSessionDeleting(sessionId: string): void {
  getDeletingSessions().add(sessionId);
}

export function unmarkSessionDeleting(sessionId: string): void {
  getDeletingSessions().delete(sessionId);
}

export function isSessionDeleting(sessionId: string): boolean {
  return globalThis.__piDeletingSessions?.has(sessionId) ?? false;
}

/** The pending-queue key is the claim key: one entry per child completion. */
function notificationKey(run: Pick<SubagentRunInfo, "sessionId" | "completedAt">): string {
  return subagentResultKey(run);
}

/**
 * Subscribe to the parent's event stream exactly once per wrapper instance.
 * agent_start/agent_settled maintain the busy flag; agent_settled and
 * prompt_done (which also fires when a prompt dies in preflight, without any
 * agent event) re-arm the flush.
 */
function ensureSubscribed(parentSessionId: string, state: ParentNotificationState): void {
  const wrapper = state.deps.getSession(parentSessionId);
  if (!wrapper || !wrapper.isAlive()) return;
  if (state.subscribedWrapper === wrapper) return;
  state.unsubscribe?.();
  state.subscribedWrapper = wrapper;
  // A run that started before this subscription is only visible through the
  // counters below; its agent_settled will still arrive and clear the flag.
  state.agentBusy = wrapper.getPromptInFlight() > 0 || !wrapper.inner.isIdle;
  state.unsubscribe = wrapper.onEvent((event) => {
    if (event.type === "agent_start") {
      state.agentBusy = true;
    } else if (event.type === "agent_settled") {
      state.agentBusy = false;
      scheduleFlush(parentSessionId, state);
    } else if (event.type === "prompt_done" || event.type === "prompt_error") {
      // A prompt that dies in preflight never emits agent_start/agent_settled;
      // once the in-flight counter is back to zero and the session is idle, the
      // busy flag it raised at subscription time must be released too.
      if (wrapper.getPromptInFlight() === 0 && wrapper.inner.isIdle) state.agentBusy = false;
      scheduleFlush(parentSessionId, state);
    }
  });
}

/** Coalesce same-tick completions into a single flush on a macrotask. */
function scheduleFlush(parentSessionId: string, state: ParentNotificationState, delayMs = 0): void {
  if (state.flushTimer) {
    if (delayMs > 0) return; // a (faster) timer is already armed
    clearTimeout(state.flushTimer); // an event arrived: deliver immediately, don't wait for the safety net
  }
  state.flushTimer = setTimeout(() => {
    state.flushTimer = null;
    void flushParent(parentSessionId, state);
  }, delayMs);
}

/**
 * Safety net for the one path that produces no completion event: a prompt that
 * dies in preflight resolves the wrapper's prompt promise with neither
 * prompt_done nor prompt_error (rpc-manager emits those only after preflight
 * acceptance). While a prompt is in flight — or a compaction keeps the session
 * non-idle without any agent event — re-check on a slow self-terminating timer.
 * Normal completions re-arm via prompt_done/agent_settled and replace this timer
 * with an immediate flush, so the net only runs during event-silent windows.
 */
const FLUSH_RECHECK_MS = 250;

async function flushParent(parentSessionId: string, state: ParentNotificationState): Promise<void> {
  if (state.flushing) return;
  state.flushing = true;
  try {
    if (state.pending.size === 0) return;
    // Deletion fence: never touch a session that is being torn down. The wrapper
    // shutdown during the DELETE clears this parent's queue entirely.
    if (state.deps.isSessionDeleting(parentSessionId)) return;

    ensureSubscribed(parentSessionId, state);
    let wrapper = state.deps.getSession(parentSessionId);
    if (!wrapper?.isAlive()) {
      // Idle-disposed parent: preserve the existing auto-wakeup, gated on the
      // deletion set. A refused reopen keeps the items pending; the next natural
      // event re-triggers evaluation. No retry loop.
      const sessionFile = await state.deps.resolveSessionPath(parentSessionId);
      if (!sessionFile) return;
      if (state.deps.isSessionDeleting(parentSessionId)) return;
      try {
        wrapper = await state.deps.reopenSession(parentSessionId, sessionFile);
      } catch (error) {
        console.warn(
          "[pi-web] subagent notification reopen failed; keeping the result pending:",
          error instanceof Error ? error.message : error,
        );
        return;
      }
      ensureSubscribed(parentSessionId, state);
    }

    // From here to the sendCustomMessage invocation: one synchronous block.
    if (state.pending.size === 0) return;
    if (state.deps.isSessionDeleting(parentSessionId)) return;
    if (!wrapper.isAlive()) return;
    if (wrapper.getPromptInFlight() > 0) {
      scheduleFlush(parentSessionId, state, FLUSH_RECHECK_MS);
      return;
    }
    if (state.agentBusy) {
      // Self-heal (review P2-1): the latch only guards against runs that started
      // before this coordinator subscribed. A prompt rejected in preflight emits
      // neither prompt_done nor prompt_error, so events alone cannot release the
      // latch. When no prompt is in flight and the session is idle, any such run
      // has finished, so the latch is stale. During a wrapper prompt's settled
      // window the in-flight count is still 1, so this cannot fire there; for an
      // extension-initiated run's settled window the send lands in the SDK's
      // defer branch, which delivers exactly once.
      if (wrapper.inner.isIdle) {
        state.agentBusy = false;
      } else {
        // An extension-initiated run is active; its agent_settled is guaranteed
        // by the SDK's _runAgentPrompt finally, so no re-check timer is needed.
        return;
      }
    }
    if (!wrapper.inner.isIdle) {
      // Compaction keeps isIdle false without any agent event; re-check slowly.
      scheduleFlush(parentSessionId, state, FLUSH_RECHECK_MS);
      return;
    }

    // Filter at flush time: results claimed since enqueue leave no message at all.
    for (const [key, run] of state.pending) {
      if (state.deps.isResultClaimed(run)) state.pending.delete(key);
    }
    const members = [...state.pending.values()];
    if (members.length === 0) return;

    const message = {
      customType: "pi-web:subagent-notification",
      content: SUBAGENT_REPORT_PREFIX + members.map((run) => subagentFinalText(run)).join("\n\n"),
      display: true,
      details: { batch: true, reports: members.map((run) => subagentToolDetails(run)) },
    };

    // Claim at invocation (at-most-once): every member becomes a permanent claim
    // in the same synchronous moment the send is invoked. A later rejection is
    // logged and never retried — a duplicate card would recreate the original
    // spam, while a missing card is recoverable via get_subagent_result.
    for (const run of members) {
      state.pending.delete(notificationKey(run));
      state.deps.claimResult(run);
    }
    try {
      const sent: Promise<void> = wrapper.inner.sendCustomMessage(message, { deliverAs: "followUp", triggerTurn: true });
      Promise.resolve(sent).catch((error) => {
        console.warn(
          "[pi-web] subagent notification delivery failed after claim; results remain available via get_subagent_result:",
          error instanceof Error ? error.message : error,
        );
      });
    } catch (error) {
      console.warn(
        "[pi-web] subagent notification delivery failed after claim; results remain available via get_subagent_result:",
        error instanceof Error ? error.message : error,
      );
    }
  } finally {
    state.flushing = false;
  }
}

/** Background completion entry point: queue the run and arm a coalesced flush. */
export function enqueueSubagentCompletion(run: SubagentRunInfo, deps: SubagentNotificationDeps): void {
  const parentSessionId = run.parentSessionId;
  const states = getNotificationStates();
  let state = states.get(parentSessionId);
  if (!state) {
    state = {
      pending: new Map(),
      deps,
      flushTimer: null,
      unsubscribe: null,
      subscribedWrapper: null,
      agentBusy: false,
      flushing: false,
    };
    states.set(parentSessionId, state);
  }
  state.deps = deps;
  // Same key (same completion) re-enqueued: the map dedupes, one notification.
  state.pending.set(notificationKey(run), run);
  ensureSubscribed(parentSessionId, state);
  scheduleFlush(parentSessionId, state);
}

/**
 * A result collected through get_subagent_result is claimed permanently by the
 * runtime, which also calls this so the queued notification disappears. Removing
 * the last pending item cancels a scheduled-but-not-yet-fired flush.
 */
export function removeClaimedSubagentResult(run: SubagentRunInfo): void {
  const state = getNotificationStates().get(run.parentSessionId);
  if (!state) return;
  state.pending.delete(notificationKey(run));
  if (state.pending.size === 0 && state.flushTimer) {
    clearTimeout(state.flushTimer);
    state.flushTimer = null;
  }
}

/** Wrapper shutdown (idle disposal, explicit shutdown, delete): drop the queue and unsubscribe. */
export function clearSubagentNotificationsForParent(parentSessionId: string): void {
  const states = getNotificationStates();
  const state = states.get(parentSessionId);
  if (!state) return;
  if (state.flushTimer) clearTimeout(state.flushTimer);
  state.unsubscribe?.();
  states.delete(parentSessionId);
}

export function getPendingSubagentNotificationCount(parentSessionId: string): number {
  return getNotificationStates().get(parentSessionId)?.pending.size ?? 0;
}

/** Test isolation: drop all pending queues, subscriptions, timers and deletion marks. */
export function resetSubagentNotificationsForTests(): void {
  const states = getNotificationStates();
  for (const state of states.values()) {
    if (state.flushTimer) clearTimeout(state.flushTimer);
    state.unsubscribe?.();
  }
  states.clear();
  globalThis.__piDeletingSessions?.clear();
}
