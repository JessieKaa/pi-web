import { createFileRoute } from "@tanstack/react-router";
import { POST as duplicateSession } from "@/app/api/sessions/[id]/duplicate/route";

export const Route = createFileRoute("/api/sessions/$id/duplicate")({
  server: {
    handlers: {
      POST: ({ request, params }) => duplicateSession(request, {
        params: Promise.resolve({ id: params.id }),
      }),
    },
  },
});
