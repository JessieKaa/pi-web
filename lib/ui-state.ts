import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { normalizeSessionFlags, type SessionFlags } from "./session-flags-core";
import { normalizeProjectGroups, type ProjectGroups } from "./project-groups";
import { normalizeNewTaskCwd, type NewTaskCwdPreference } from "./new-task-cwd";
export type { SessionFlags } from "./session-flags-core";
export type { ProjectGroup, ProjectGroups } from "./project-groups";
export interface UiState { version: 1; sessionFlags: SessionFlags; projectGroups: ProjectGroups; newTaskCwd: NewTaskCwdPreference }
export function getUiStatePath(agentDir = getAgentDir()): string { return join(agentDir, "pi-web-ui-state.json"); }
/** Rotating copies of the store, so a bad write can always be undone. */
export function getUiStateBackupDir(agentDir = getAgentDir()): string { return join(agentDir, "pi-web-backups"); }
const MAX_UI_STATE_BACKUPS = 20;
export function normalizeUiState(value: unknown): UiState {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return { version: 1, sessionFlags: normalizeSessionFlags(record.sessionFlags), projectGroups: normalizeProjectGroups(record.projectGroups), newTaskCwd: normalizeNewTaskCwd(record.newTaskCwd) };
}

function legacyPath(path: string): string {
  return join(dirname(path), "pi-web-session-flags.json");
}

/** Make a directory entry durable before a follow-up removal relies on it. */
function syncDirectory(path: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dirname(path), "r");
    fsyncSync(fd);
  } catch {
    // Directory fsync is best-effort on platforms that do not allow it.
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

/**
 * Publish the merged store without ever replacing a concurrently created one,
 * migrating the legacy flags file exactly once. A crash after publishing but
 * before removing the legacy file leaves both, which the next run reconciles.
 */
function initialize(path: string, strict: boolean): void {
  if (existsSync(path)) return;
  const legacy = legacyPath(path);
  let flags: unknown = {};
  let legacyExists = existsSync(legacy);
  if (legacyExists) {
    try {
      flags = JSON.parse(readFileSync(legacy, "utf8"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        // Do not publish an empty store over an unreadable one: the next write
        // would replace real user state with defaults.
        if (strict) throw new Error(`Could not read ${legacy}: ${error instanceof Error ? error.message : String(error)}`);
        legacyExists = false;
        flags = {};
      } else {
        legacyExists = false;
      }
    }
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.init`;
  try {
    writePrivateFileAtomicSync(temp, JSON.stringify(normalizeUiState({ sessionFlags: flags }), null, 2));
    let published = false;
    try {
      linkSync(temp, path);
      published = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (published) {
      // The new name must be durable before the legacy copy disappears.
      syncDirectory(path);
      if (legacyExists) {
        try {
          unlinkSync(legacy);
          syncDirectory(path);
        } catch { /* the legacy file may already be gone */ }
      }
    } else if (legacyExists) {
      // Another process created the store first; nothing to migrate.
    }
  } finally {
    try { unlinkSync(temp); } catch { /* ignore */ }
  }
}

/** Strict read: a missing file is empty state, but an unreadable one throws. */
export function readUiStateStrict(uiStatePath = getUiStatePath()): UiState {
  initialize(uiStatePath, true);
  if (!existsSync(uiStatePath)) return normalizeUiState({});
  return normalizeUiState(JSON.parse(readFileSync(uiStatePath, "utf8")));
}

/** Best-effort read for display paths; a corrupt file reads as empty. */
export function readUiState(uiStatePath = getUiStatePath()): UiState {
  try {
    return readUiStateStrict(uiStatePath);
  } catch {
    return normalizeUiState({});
  }
}
/**
 * Keep the previous contents before replacing the store. A mistaken write (a
 * test script clearing groups, a bad migration) is then a copy away from undo
 * instead of unrecoverable.
 */
function backUpUiState(uiStatePath: string, previous: string): void {
  try {
    const dir = getUiStateBackupDir(dirname(uiStatePath));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Rapid successive writes land in the same millisecond, so the name needs a
    // unique suffix or a backup would overwrite the one before it.
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    writePrivateFileAtomicSync(join(dir, `ui-state-${stamp}-${randomUUID().slice(0, 8)}.json`), previous);
    const kept = readdirSync(dir).filter((name) => name.startsWith("ui-state-")).sort();
    for (const name of kept.slice(0, Math.max(0, kept.length - MAX_UI_STATE_BACKUPS))) {
      try { unlinkSync(join(dir, name)); } catch { /* ignore */ }
    }
  } catch {
    // Backups must never make a legitimate write fail.
  }
}

export function writeUiState(state: unknown, uiStatePath = getUiStatePath()): UiState {
  const normalized = normalizeUiState(state);
  let previous: string | null = null;
  try { previous = readFileSync(uiStatePath, "utf8"); } catch { /* first write */ }
  if (previous !== null && previous !== JSON.stringify(normalized, null, 2)) backUpUiState(uiStatePath, previous);
  mkdirSync(dirname(uiStatePath), { recursive: true, mode: 0o700 });
  writePrivateFileAtomicSync(uiStatePath, JSON.stringify(normalized, null, 2));
  return normalized;
}
export async function updateUiState<T>(mutate: (state: UiState) => { state: UiState; result: T }, uiStatePath = getUiStatePath()): Promise<T> {
  // Strict: an unreadable store must fail the request instead of being replaced
  // by the empty state this update was computed from.
  initialize(uiStatePath, true);
  if (!existsSync(uiStatePath)) throw new Error("UI state store is unavailable");
  const release = await lockfile.lock(uiStatePath, { retries: { retries: 10, factor: 2, minTimeout: 100, maxTimeout: 10_000, randomize: true }, stale: 30_000 });
  try {
    const { state, result } = mutate(readUiStateStrict(uiStatePath));
    writeUiState(state, uiStatePath);
    return result;
  } finally { await release(); }
}
