import {
  attachSessionProjectInfo,
  getSessionListGeneration,
  listAllSessions,
  mergeSessionLists,
} from "@/lib/session-reader";
import { getRpcSessionInfos, getRunningRpcSessionIds } from "@/lib/rpc-manager";
import { attachSessionRelations } from "@/lib/session-relations";
import { jsonResponseCached } from "@/lib/json-response";
import type { SessionInfo } from "@/lib/types";


const SESSION_LIST_FIRST_MESSAGE_CHARS = 200;
// The sidebar polls this endpoint. Reuse a scan for a few seconds unless the
// caller explicitly forces a refresh; mutations already invalidate this cache.
const SESSION_LIST_CACHE_MAX_AGE_MS = 60_000;

export function compactSessionForList(session: SessionInfo): SessionInfo {
  if (session.firstMessage.length <= SESSION_LIST_FIRST_MESSAGE_CHARS) return session;
  return { ...session, firstMessage: session.firstMessage.slice(0, SESSION_LIST_FIRST_MESSAGE_CHARS) };
}

export async function GET(req: Request) {
  try {
    const force = new URL(req.url).searchParams.get("force") === "1";
    const [persistedSessions, runtimeSessions] = await Promise.all([
      listAllSessions({ force, maxAgeMs: force ? 0 : SESSION_LIST_CACHE_MAX_AGE_MS }),
      attachSessionProjectInfo(getRpcSessionInfos()),
    ]);
    const sessions = attachSessionRelations(mergeSessionLists(persistedSessions, runtimeSessions)).map(compactSessionForList);
    const runningSessionIds = getRunningRpcSessionIds();
    return jsonResponseCached(
      req,
      { sessions, runningSessionIds },
      {
        // Serialize once per revision: the sidebar polls this endpoint and the
        // body is ~2 MB (≈370 KB gzipped).
        cacheKey: force ? null : `${getSessionListGeneration()}:${runningSessionIds.join(",")}`,
        init: { headers: { "Cache-Control": "no-store" } },
      },
    );
  } catch (error) {
    return Response.json(
      { error: String(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
