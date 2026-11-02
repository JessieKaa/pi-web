import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { configureHttpDispatcher } from "@/lib/http-dispatcher";

configureHttpDispatcher();

export default createServerEntry({
  fetch(request) {
    // This app uses API routes only. Block the unused server-function transport
    // before TanStack can parse query payloads or read request bodies.
    const pathname = new URL(request.url).pathname;
    if (pathname === "/_serverFn" || pathname.startsWith("/_serverFn/")) {
      return new Response("Not Found", { status: 404 });
    }
    return handler.fetch(request);
  },
});
