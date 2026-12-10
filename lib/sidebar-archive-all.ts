import type { SessionInfo } from "./types";

/** Match sidebar project grouping, without archiving subagents independently. */
export function sessionIdsToArchive(
  sessions: readonly Pick<SessionInfo, "id" | "cwd" | "projectRoot" | "sessionRole">[],
  projectPath: string,
  archivedIds: ReadonlySet<string>,
): string[] {
  return [...new Set(sessions
    .filter((session) => session.sessionRole !== "subagent"
      && !archivedIds.has(session.id)
      && (session.projectRoot ?? session.cwd) === projectPath)
    .map((session) => session.id))];
}
