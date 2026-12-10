/**
 * How the Recent section labels the project each session belongs to.
 *
 * Measured on a real catalogue: 8 recent groups, each holding exactly one
 * session, cost ~280px of bare project headings out of ~584px — 48% of the
 * section for labels alone. The heading is only worth its height when a group
 * actually holds several sessions.
 */

export type RecentProjectLabelMode = "full" | "short" | "hidden";

/** Browser-local preference, like the other sidebar view options. */
export const RECENT_PROJECT_LABEL_STORAGE_KEY = "pi-web:recent-project-label";

/** `short` drops the heading of single-session groups and tightens the rest. */
export const DEFAULT_RECENT_PROJECT_LABEL_MODE: RecentProjectLabelMode = "short";

export const RECENT_PROJECT_LABEL_MODES: readonly RecentProjectLabelMode[] = ["full", "short", "hidden"];

export function parseRecentProjectLabelMode(value: unknown): RecentProjectLabelMode {
  return value === "full" || value === "short" || value === "hidden"
    ? value
    : DEFAULT_RECENT_PROJECT_LABEL_MODE;
}

/** Cycles the mode for the header toggle: full → short → hidden → full. */
export function nextRecentProjectLabelMode(mode: RecentProjectLabelMode): RecentProjectLabelMode {
  const index = RECENT_PROJECT_LABEL_MODES.indexOf(mode);
  return RECENT_PROJECT_LABEL_MODES[(index + 1) % RECENT_PROJECT_LABEL_MODES.length];
}

export interface RecentProjectHeadingPlan {
  /** Render the standalone heading row above the group's sessions. */
  heading: boolean;
  /** Render that heading at the compact height instead of the full one. */
  compact: boolean;
  /** Show the project name inline on each session row of the group. */
  prefix: boolean;
}

/**
 * - `full`: today's layout, a heading above every group.
 * - `short`: no heading when the group holds one session (the common case) —
 *   the name moves inline onto that row; several sessions keep a compact heading.
 * - `hidden`: no project names at all.
 */
export function planRecentProjectHeading(
  mode: RecentProjectLabelMode,
  sessionCount: number,
): RecentProjectHeadingPlan {
  const count = Number.isFinite(sessionCount) ? Math.max(0, Math.trunc(sessionCount)) : 0;
  if (count === 0) return { heading: false, compact: true, prefix: false };
  if (mode === "hidden") return { heading: false, compact: true, prefix: false };
  if (mode === "full") return { heading: true, compact: false, prefix: false };
  return count === 1
    ? { heading: false, compact: true, prefix: true }
    : { heading: true, compact: true, prefix: false };
}
