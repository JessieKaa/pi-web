import { applySessionFlagChange, parseSessionFlagChange, readSessionFlags } from "@/lib/session-flags";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

// GET /api/session-flags  → { starred, archived, pinnedRecent }
// PUT /api/session-flags  body: { kind, ids: string[], value: boolean }
// Shared by every browser, so two tabs (or two browsers) agree on which sessions
// are starred, archived, or pinned in the recent list.
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return Response.json({ error: "Untrusted API request" }, { status: 403 });
  }
  try {
    return Response.json(readSessionFlags());
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return Response.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const change = parseSessionFlagChange(body);
  if ("error" in change) return Response.json(change, { status: 400 });
  try {
    return Response.json(await applySessionFlagChange(change));
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500 });
  }
}
