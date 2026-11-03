import type { SessionInfo } from "./types";

export const PROJECT_SESSION_INITIAL_LIMIT = 10;
export const PROJECT_SESSION_INCREMENT = 20;

/** The input is already filtered and ordered by recency. Important rows are extra. */
export function discloseProjectSessions(
  sessions: SessionInfo[],
  limit: number,
  selectedId: string | null,
  activeIds: ReadonlySet<string>,
  unreadIds: ReadonlySet<string>,
): { visible: SessionInfo[]; remaining: number } {
  let extra = Math.max(0, limit - PROJECT_SESSION_INITIAL_LIMIT);
  const visible = sessions.filter((session, index) => {
    if (index < PROJECT_SESSION_INITIAL_LIMIT || session.id === selectedId || activeIds.has(session.id) || unreadIds.has(session.id)) return true;
    if (extra === 0) return false;
    extra--;
    return true;
  });
  return { visible, remaining: sessions.length - visible.length };
}
