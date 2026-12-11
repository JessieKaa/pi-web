export type SendKeyMode = "enter" | "ctrl-enter";

export const SEND_KEY_STORAGE_KEY = "pi-web:send-key";

export function parseSendKeyMode(value: unknown): SendKeyMode | null {
  return value === "ctrl-enter" ? "ctrl-enter" : value === "enter" ? "enter" : null;
}

export function readSendKeyMode(storage?: Pick<Storage, "getItem"> | null): SendKeyMode {
  if (!storage) return "enter";
  try {
    return parseSendKeyMode(storage.getItem(SEND_KEY_STORAGE_KEY)) ?? "enter";
  } catch {
    return "enter";
  }
}

export function writeSendKeyMode(mode: SendKeyMode, storage?: Pick<Storage, "setItem"> | null): void {
  if (!storage) return;
  try {
    storage.setItem(SEND_KEY_STORAGE_KEY, mode);
  } catch {
    // Browser storage is best-effort.
  }
}
