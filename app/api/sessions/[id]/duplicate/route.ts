import { existsSync } from "fs";
import { dirname } from "path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  attachSessionProjectInfo,
  cacheSessionPath,
  invalidateSessionListCache,
  listAllSessions,
  resolveSessionPath,
} from "@/lib/session-reader";
import { attachSessionRelations, isReservedSubagentSessionName } from "@/lib/session-relations";
import { getRpcSession } from "@/lib/rpc-manager";

// POST /api/sessions/[id]/duplicate
// Copies the whole session file into a new independent session. Unlike the
// message-level "fork" command, every entry (all branches, labels and the
// current leaf) is retained; only the header gets a fresh UUIDv7.
export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const rpc = getRpcSession(id);
    const live = rpc?.isAlive() ? rpc : undefined;
    // The live manager persists every completed entry, but a turn in flight
    // can still hold an unflushed partial message. Refuse instead of copying
    // an incomplete snapshot.
    if (live?.isRunning()) {
      return Response.json({ error: "Cannot duplicate while the session is running" }, { status: 409 });
    }

    const liveFile = live ? (live.sessionFile || live.inner.sessionManager.getSessionFile() || "") : "";
    const filePath = liveFile && existsSync(liveFile)
      ? liveFile
      : live
        ? null
        : await resolveSessionPath(id);
    if (!filePath) {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }

    const source = SessionManager.open(filePath, dirname(filePath));
    if (!source.getHeader()) {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }
    // A subagent session's name encodes its parent and run id; copying that
    // reserved identity would forge a second child of the same run.
    if (isReservedSubagentSessionName(source.getSessionName())) {
      return Response.json({ error: "subagent sessions cannot be duplicated" }, { status: 409 });
    }

    // forkFrom mints a UUIDv7 and writes every non-header entry to a new file
    // next to the source, keeping `parentSession` as lineage metadata.
    const copy = SessionManager.forkFrom(filePath, source.getCwd(), dirname(filePath));
    const newSessionId = copy.getSessionId();
    const newSessionFile = copy.getSessionFile();
    if (!newSessionFile) throw new Error("Failed to create duplicated session");
    cacheSessionPath(newSessionId, newSessionFile);
    invalidateSessionListCache();

    const persisted = await listAllSessions();
    const found = persisted.find((candidate) => candidate.id === newSessionId) ?? null;
    // Hydrate the returned entry like GET /api/sessions does (projectRoot and
    // sessionRole), so the sidebar can select the copy without waiting for its
    // next catalogue scan.
    const [session] = found ? attachSessionRelations(await attachSessionProjectInfo([found])) : [];
    return Response.json({ sessionId: newSessionId, filePath: newSessionFile, session: session ?? null });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
