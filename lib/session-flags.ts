import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { writePrivateFileAtomicSync } from "./atomic-file";

/**
 * Session flags the sidebar shares between browsers: starred, archived, and the
 * "recent" pins. They used to live in `localStorage`, which made two browsers on
 * the same machine disagree. They are user state, not pi state, so they live in
 * their own file next to `pi-web-projects.json`.
 */

export type SessionFlagKind = "starred" | "archived" | "pinnedRecent";

export const SESSION_FLAG_KINDS: readonly SessionFlagKind[] = ["starred", "archived", "pinnedRecent"];

export interface SessionFlags {
  starred: string[];
  archived: string[];
  pinnedRecent: string[];
}

export interface SessionFlagChange {
  kind: SessionFlagKind;
  ids: string[];
  value: boolean;
}

interface SessionFlagsFile extends SessionFlags {
  version: 1;
}

const MAX_IDS_PER_KIND = 5000;

export function getSessionFlagsPath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web-session-flags.json");
}

/** Stable order (sorted, de-duplicated) so diffs and ETags stay meaningful. */
export function normalizeSessionFlagIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  for (const item of value) {
    if (typeof item === "string" && item.trim()) ids.add(item.trim());
  }
  return [...ids].sort().slice(0, MAX_IDS_PER_KIND);
}

export function normalizeSessionFlags(value: unknown): SessionFlags {
  const record = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  return {
    starred: normalizeSessionFlagIds(record.starred),
    archived: normalizeSessionFlagIds(record.archived),
    pinnedRecent: normalizeSessionFlagIds(record.pinnedRecent),
  };
}

export function readSessionFlags(flagsPath = getSessionFlagsPath()): SessionFlags {
  if (!existsSync(flagsPath)) return normalizeSessionFlags({});
  try {
    const parsed = JSON.parse(readFileSync(flagsPath, "utf8")) as Partial<SessionFlagsFile>;
    return normalizeSessionFlags(parsed);
  } catch {
    return normalizeSessionFlags({});
  }
}

export function writeSessionFlags(flags: unknown, flagsPath = getSessionFlagsPath()): SessionFlags {
  const normalized = normalizeSessionFlags(flags);
  const parent = dirname(flagsPath);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
  writePrivateFileAtomicSync(
    flagsPath,
    JSON.stringify({ version: 1, ...normalized } satisfies SessionFlagsFile, null, 2),
  );
  return normalized;
}

/** Apply one add/remove, under the same lock pi's other stores use. */
export async function applySessionFlagChange(
  change: SessionFlagChange,
  flagsPath = getSessionFlagsPath(),
): Promise<SessionFlags> {
  const parent = dirname(flagsPath);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!existsSync(flagsPath)) writeSessionFlags({}, flagsPath);

  const release = await lockfile.lock(flagsPath, {
    retries: { retries: 10, factor: 2, minTimeout: 100, maxTimeout: 10_000, randomize: true },
    stale: 30_000,
  });
  try {
    const current = readSessionFlags(flagsPath);
    const ids = new Set(current[change.kind]);
    for (const id of change.ids) {
      if (change.value) ids.add(id);
      else ids.delete(id);
    }
    return writeSessionFlags({ ...current, [change.kind]: [...ids] }, flagsPath);
  } finally {
    await release();
  }
}

export function parseSessionFlagChange(body: unknown): SessionFlagChange | { error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { error: "Expected a JSON object" };
  }
  const record = body as Record<string, unknown>;
  const kind = record.kind;
  if (!SESSION_FLAG_KINDS.includes(kind as SessionFlagKind)) {
    return { error: `kind must be one of ${SESSION_FLAG_KINDS.join(", ")}` };
  }
  const rawIds = record.ids;
  const ids = Array.isArray(rawIds)
    ? normalizeSessionFlagIds(rawIds)
    : typeof rawIds === "string" ? normalizeSessionFlagIds([rawIds]) : [];
  if (ids.length === 0) return { error: "ids must name at least one session" };
  if (typeof record.value !== "boolean") return { error: "value must be true or false" };
  return { kind: kind as SessionFlagKind, ids, value: record.value };
}
