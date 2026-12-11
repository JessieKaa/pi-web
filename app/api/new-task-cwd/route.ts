import { statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { allowFileRoot } from "@/lib/file-access";
import { normalizeNewTaskCwd } from "@/lib/new-task-cwd";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { readUiState, updateUiState } from "@/lib/ui-state";

export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  return Response.json(readUiState().newTaskCwd, { headers: { "Cache-Control": "no-store" } });
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(req)) return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
  let body: unknown;
  try { body = await req.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "Invalid preference" }, { status: 400 });
  const { mode, cwd } = body as Record<string, unknown>;
  if (mode !== "follow-selection" && mode !== "configured" && mode !== "configured-fallback") return Response.json({ error: "Invalid mode" }, { status: 400 });
  let normalizedCwd: string | undefined;
  if (mode !== "follow-selection") {
    if (typeof cwd !== "string" || !cwd.trim() || cwd.includes("\0")) return Response.json({ error: "Path is required" }, { status: 400 });
    const input = cwd.trim();
    normalizedCwd = input === "~" ? homedir() : input.startsWith("~/") ? resolve(homedir(), input.slice(2)) : resolve(input);
    try {
      if (!statSync(normalizedCwd).isDirectory()) throw new Error("Not a directory");
    } catch { return Response.json({ error: "Directory does not exist" }, { status: 400 }); }
  }
  const preference = normalizeNewTaskCwd({ mode, cwd: normalizedCwd });
  try {
    const result = await updateUiState(state => ({ state: { ...state, newTaskCwd: preference }, result: preference }));
    if (normalizedCwd) allowFileRoot(normalizedCwd);
    return Response.json(result);
  } catch (error) { return Response.json({ error: String(error) }, { status: 500 }); }
}
