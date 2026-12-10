/**
 * Bounding warm AgentSession wrappers.
 *
 * `PI_WEB_IDLE_TIMEOUT_MS=0` (the installed-service default) disables time-based
 * eviction so switching sessions stays instant. Without a cap, every session the
 * user ever opens stays resident until the server restarts. This keeps at most
 * `cap` **idle** wrappers: running ones, leased ones (an active SSE stream), and
 * the wrapper that is being created right now are never evicted.
 */

export const DEFAULT_MAX_IDLE_SESSIONS = 8;

export function resolveMaxIdleSessions(raw = process.env.PI_WEB_MAX_IDLE_SESSIONS): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_IDLE_SESSIONS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    console.warn(`[pi-web] invalid PI_WEB_MAX_IDLE_SESSIONS "${raw}", falling back to ${DEFAULT_MAX_IDLE_SESSIONS}`);
    return DEFAULT_MAX_IDLE_SESSIONS;
  }
  return parsed;
}

export interface IdleSessionCandidate {
  id: string;
  /** Last command, lease renewal, or creation. Older is evicted first. */
  lastUsedAt: number;
  running: boolean;
  leased: boolean;
  shuttingDown: boolean;
}

/**
 * The wrappers to shut down so that at most `cap` idle ones remain.
 * A negative `cap` disables the bound; `cap: 0` evicts every idle wrapper.
 * `keepId` is the session being created and is never a candidate.
 */
export function selectSessionsToEvict(
  candidates: readonly IdleSessionCandidate[],
  cap: number,
  options: { keepId?: string } = {},
): string[] {
  if (cap < 0) return [];
  const idle = candidates
    .filter((candidate) => candidate.id !== options.keepId)
    .filter((candidate) => !candidate.running && !candidate.leased && !candidate.shuttingDown)
    .sort((left, right) => left.lastUsedAt - right.lastUsedAt || left.id.localeCompare(right.id));
  const overflow = idle.length - cap;
  return overflow > 0 ? idle.slice(0, overflow).map((candidate) => candidate.id) : [];
}
