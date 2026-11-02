import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { getNormalizedURL } from "@tanstack/react-router/ssr/server";
import { configureHttpDispatcher } from "@/lib/http-dispatcher";

configureHttpDispatcher();

export default createServerEntry({
  fetch(request) {
    // This app uses API routes only. Block the unused server-function transport
    // before TanStack can parse query payloads or read request bodies. Match its
    // routing normalization so encoded prefixes cannot bypass the block.
    const pathname = getNormalizedURL(new URL(request.url)).url.pathname;
    if (pathname === "/_serverFn" || pathname.startsWith("/_serverFn/")) {
      return new Response("Not Found", { status: 404 });
    }
    return handler.fetch(request);
  },
});
