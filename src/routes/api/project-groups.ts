import { createFileRoute } from "@tanstack/react-router";
import { GET as GETHandler, PUT as PUTHandler, PATCH as PATCHHandler, DELETE as DELETEHandler } from "@/app/api/project-groups/route";

export const Route = createFileRoute("/api/project-groups")({
  server: {
    handlers: {
      GET: ({ request }) => GETHandler(request),
      PUT: ({ request }) => PUTHandler(request),
      PATCH: ({ request }) => PATCHHandler(request),
      DELETE: ({ request }) => DELETEHandler(request),
    },
  },
});
