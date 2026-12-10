import {
  isEventIncludedInSnapshot,
  toClientAgentEvent,
  type AgentEventLike,
} from "./agent-event-wire";
import { getPromptGeneration } from "./prompt-generation";
import { shouldRenewLease } from "./session-liveness";

export interface AgentEventStreamSession {
  readonly isStreaming: boolean;
  readonly streamingMessage: unknown;
  onEvent(listener: (event: AgentEventLike) => void): () => void;
  setSessionLease?(expiresAt?: number): void;
  hasActiveSessionLease?(now?: number): boolean;
}

export type AgentEventStreamMode = "passive" | "active";

export interface AgentEventStreamOptions {
  /** Active streams own the runtime lease; passive observers never renew it. */
  mode?: AgentEventStreamMode;
}

const HEARTBEAT_INTERVAL_MS = 30_000;
const openEventStreams = new Set<() => void>();

/**
 * Register a long-lived response so process shutdown can end it. An open SSE
 * response keeps `server.close()` pending, which is why a service restart used
 * to burn the full graceful-shutdown timeout before the process could exit.
 */
export function registerShutdownStream(close: () => void): () => void {
  openEventStreams.add(close);
  return () => { openEventStreams.delete(close); };
}

/** Drop live SSE responses during process shutdown so a restart does not leave them hanging. */
export function closeAllAgentEventStreams(): void {
  for (const close of [...openEventStreams]) close();
  openEventStreams.clear();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Open the SSE transport immediately, then publish the session snapshot only
 * after the agent is ready and its event listener has been installed.
 */
export function createAgentEventStream(
  req: Request,
  sessionId: string,
  sessionPromise: Promise<AgentEventStreamSession | null>,
  modeOrOptions: AgentEventStreamMode | AgentEventStreamOptions = "active",
): ReadableStream<Uint8Array> {
  const mode = typeof modeOrOptions === "string"
    ? modeOrOptions
    : modeOrOptions.mode ?? "active";
  let cancelStream: (closeController: boolean) => void = () => {};

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;
      let abortHandler: (() => void) | null = null;
      let leasedSession: AgentEventStreamSession | undefined;

      let closeStream: (() => void) | null = null;
      let unregisterStream: (() => void) | null = null;
      const cleanup = (closeController: boolean) => {
        if (closed) return;
        closed = true;
        unregisterStream?.();
        unregisterStream = null;
        if (heartbeat !== null) clearInterval(heartbeat);
        unsubscribe?.();
        unsubscribe = null;
        if (abortHandler) req.signal.removeEventListener("abort", abortHandler);
        if (closeController) {
          try { controller.close(); } catch { /* stream already closed */ }
        }
      };
      cancelStream = cleanup;
      closeStream = () => cleanup(true);
      unregisterStream = registerShutdownStream(closeStream);

      const enqueueText = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup(false);
        }
      };
      const encode = (data: unknown) => {
        enqueueText(`data: ${JSON.stringify(data)}\n\n`);
      };
      const forwardEvent = (event: AgentEventLike, snapshot: unknown) => {
        if (isEventIncludedInSnapshot(event, snapshot)) return;
        const clientEvent = toClientAgentEvent(event);
        if (clientEvent) {
          // Stamp the generation that was current when the event was emitted;
          // the client drops terminal events older than its latest prompt.
          encode({ ...clientEvent, promptGeneration: getPromptGeneration(sessionId) });
        }
      };

      const publishSession = async () => {
        try {
          const session = await sessionPromise;
          if (closed) return;

          if (session === null) {
            encode({
              type: "connected",
              sessionId,
              runtime: "absent",
              isStreaming: false,
            });
            return;
          }

          const bufferedEvents: AgentEventLike[] = [];
          let snapshotPublished = false;
          const handleEvent = (event: AgentEventLike) => {
            if (!snapshotPublished) {
              bufferedEvents.push(event);
              return;
            }
            forwardEvent(event, snapshot);
          };

          const stopListening = session.onEvent(handleEvent);
          if (closed) {
            stopListening();
            return;
          }
          unsubscribe = stopListening;

          const snapshot = session.streamingMessage;
          if (mode === "active") {
            session.setSessionLease?.();
            leasedSession = session;
          }
          encode({
            type: "connected",
            sessionId,
            runtime: "live",
            isStreaming: session.isStreaming,
          });
          for (const event of bufferedEvents) forwardEvent(event, snapshot);
          if (snapshot !== undefined && snapshot !== null) {
            encode({ type: "message_start", message: snapshot });
          }
          snapshotPublished = true;
        } catch (error) {
          if (closed) return;
          encode({
            type: "startup_error",
            errorMessage: `Failed to start agent: ${errorMessage(error)}`,
          });
          cleanup(true);
        }
      };

      // Attach the rejection handler before checking the request signal. The
      // route may already have started a shared cold-start promise.
      void publishSession();

      abortHandler = () => cleanup(true);
      if (req.signal.aborted) {
        cleanup(true);
        return;
      }
      req.signal.addEventListener("abort", abortHandler, { once: true });

      let leaseRenewals = 0;
      heartbeat = setInterval(() => {
        if (leasedSession?.hasActiveSessionLease?.()) {
          if (shouldRenewLease(leaseRenewals)) {
            leaseRenewals += 1;
            leasedSession.setSessionLease?.();
          } else {
            // Stop renewing: a stream that never closed must not pin the session.
            leasedSession = undefined;
          }
        }
        enqueueText(":\n\n");
        encode({ type: "heartbeat" });
      }, HEARTBEAT_INTERVAL_MS);

      // Force the response headers through without claiming that the agent is
      // ready. The client waits for the later `connected` data event.
      enqueueText(":\n\n");
    },
    cancel() {
      cancelStream(false);
    },
  });
}
