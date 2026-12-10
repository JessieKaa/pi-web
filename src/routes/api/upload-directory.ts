import { createFileRoute } from "@tanstack/react-router";
import { GET as GETHandler } from "@/app/api/upload-directory/route";

export const Route = createFileRoute("/api/upload-directory")({
  server: {
    handlers: {
      GET: ({ request }) => GETHandler(request),
    },
  },
});
