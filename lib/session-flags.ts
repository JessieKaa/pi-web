import { getUiStatePath, readUiState, updateUiState, writeUiState } from "./ui-state";
import { normalizeSessionFlags, type SessionFlagChange, type SessionFlags } from "./session-flags-core";
export * from "./session-flags-core";
export const getSessionFlagsPath = getUiStatePath;
export function readSessionFlags(flagsPath = getSessionFlagsPath()): SessionFlags { return readUiState(flagsPath).sessionFlags; }
export function writeSessionFlags(flags: unknown, flagsPath = getSessionFlagsPath()): SessionFlags {
  return writeUiState({ ...readUiState(flagsPath), sessionFlags: normalizeSessionFlags(flags) }, flagsPath).sessionFlags;
}
export async function applySessionFlagChange(change: SessionFlagChange, flagsPath = getSessionFlagsPath()): Promise<SessionFlags> {
  return updateUiState(state => {
    const ids = new Set(state.sessionFlags[change.kind]);
    for (const id of change.ids) { if (change.value) ids.add(id); else ids.delete(id); }
    const sessionFlags = normalizeSessionFlags({ ...state.sessionFlags, [change.kind]: [...ids] });
    return { state: { ...state, sessionFlags }, result: sessionFlags };
  }, flagsPath);
}
