import { getRunningRpcSessionIds, subscribeRunningSessions } from "@/lib/rpc-manager";
import { registerShutdownStream } from "@/lib/agent-event-stream";


// GET /api/agent/running/events - SSE stream of the set of currently-running
// session ids. Pushes an update whenever any session starts or stops working,
// so the sidebar never has to poll.
export async function GET(req: Request) {
  if (req.signal.aborted) return new Response(null, { status: 204 });
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      const encode = (data: unknown) => {
        const text = `data: ${JSON.stringify(data)}\n\n`;
        controller.enqueue(encoder.encode(text));
      };

      // Subscribe BEFORE taking the initial snapshot so no state change can slip
      // through the gap between snapshot and subscription.
      const unsubscribe = subscribeRunningSessions((ids) => {
        try {
          encode({ type: "running", runningSessionIds: ids });
        } catch {
          // controller already closed
        }
      });

      // Initial snapshot so the client renders the correct state immediately.
      // (A duplicate frame here is harmless: the client just sets the same set.)
      encode({ type: "running", runningSessionIds: getRunningRpcSessionIds() });

      // Heartbeat to keep the connection alive through proxies/timeouts. It
      // carries the snapshot as a data frame so browsers can tell a live stream
      // from a half-open socket: comment-only keepalives never reach code.
      const heartbeat = setInterval(() => {
        try {
          encode({ type: "running", runningSessionIds: getRunningRpcSessionIds() });
        } catch {
          // controller already closed
        }
      }, 30_000);

      const cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
        req.signal?.removeEventListener("abort", cleanup);
        unregister();
        try { controller.close(); } catch { /* already closed */ }
      };

      // Sidebars hold this stream open for the life of the tab. Without
      // registering it, shutdown waits for the response to end on its own.
      const unregister = registerShutdownStream(cleanup);
      req.signal?.addEventListener("abort", cleanup);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
