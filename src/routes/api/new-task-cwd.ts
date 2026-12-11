import { createFileRoute } from "@tanstack/react-router";
import { GET as GETHandler, PUT as PUTHandler } from "@/app/api/new-task-cwd/route";

export const Route = createFileRoute("/api/new-task-cwd")({
  server: { handlers: {
    GET: ({ request }) => GETHandler(request),
    PUT: ({ request }) => PUTHandler(request),
  } },
});
