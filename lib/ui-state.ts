import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { normalizeSessionFlags, type SessionFlags } from "./session-flags-core";
import { normalizeProjectGroups, type ProjectGroups } from "./project-groups";
export type { SessionFlags } from "./session-flags-core";
export type { ProjectGroup, ProjectGroups } from "./project-groups";
export interface UiState { version: 1; sessionFlags: SessionFlags; projectGroups: ProjectGroups }
export function getUiStatePath(agentDir = getAgentDir()): string { return join(agentDir, "pi-web-ui-state.json"); }
export function normalizeUiState(value: unknown): UiState {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return { version: 1, sessionFlags: normalizeSessionFlags(record.sessionFlags), projectGroups: normalizeProjectGroups(record.projectGroups) };
}
// Publish the initial file without ever replacing a concurrently created store.
function initialize(path: string): void {
  if (existsSync(path)) return;
  const parent = dirname(path);
  const legacy = join(parent, "pi-web-session-flags.json");
  let flags: unknown = {};
  let migrated = false;
  try { flags = JSON.parse(readFileSync(legacy, "utf8")); migrated = true; } catch { /* best effort */ }
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.init`;
  try {
    writePrivateFileAtomicSync(temp, JSON.stringify(normalizeUiState({ sessionFlags: flags }), null, 2));
    try { linkSync(temp, path); if (migrated) { try { unlinkSync(legacy); } catch { /* best effort */ } } }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally { try { unlinkSync(temp); } catch { /* best effort */ } }
}
export function readUiState(uiStatePath = getUiStatePath()): UiState {
  try {
    if (!existsSync(uiStatePath) && existsSync(join(dirname(uiStatePath), "pi-web-session-flags.json"))) initialize(uiStatePath);
    return normalizeUiState(JSON.parse(readFileSync(uiStatePath, "utf8")));
  } catch { return normalizeUiState({}); }
}
export function writeUiState(state: unknown, uiStatePath = getUiStatePath()): UiState {
  const normalized = normalizeUiState(state);
  mkdirSync(dirname(uiStatePath), { recursive: true, mode: 0o700 });
  writePrivateFileAtomicSync(uiStatePath, JSON.stringify(normalized, null, 2));
  return normalized;
}
export async function updateUiState<T>(mutate: (state: UiState) => { state: UiState; result: T }, uiStatePath = getUiStatePath()): Promise<T> {
  initialize(uiStatePath);
  const release = await lockfile.lock(uiStatePath, { retries: { retries: 10, factor: 2, minTimeout: 100, maxTimeout: 10_000, randomize: true }, stale: 30_000 });
  try { const { state, result } = mutate(readUiState(uiStatePath)); writeUiState(state, uiStatePath); return result; }
  finally { await release(); }
}
