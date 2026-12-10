import { parseQueueModeUpdate } from "@/lib/queue-modes";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

function optionalCwd(req: Request): string | undefined {
  return new URL(req.url).searchParams.get("cwd") || undefined;
}

export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return Response.json({ error: "Untrusted API request" }, { status: 403 });
  }
  const { getRpcQueueModes } = await import("@/lib/rpc-manager");
  return Response.json(getRpcQueueModes(optionalCwd(req)));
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
  const modes = parseQueueModeUpdate(body);
  if ("error" in modes) return Response.json(modes, { status: 400 });

  try {
    const { applyRpcQueueModes, getRpcQueueModes } = await import("@/lib/rpc-manager");
    const cwd = optionalCwd(req);
    const sessions = applyRpcQueueModes(modes, cwd);
    // SDK setters queue synchronous file writes on a promise chain. Let it drain
    // before re-reading through a fresh SettingsManager when no session is live.
    if (sessions === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    return Response.json({ ...getRpcQueueModes(cwd), sessions });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
