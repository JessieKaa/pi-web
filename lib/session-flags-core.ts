export type SessionFlagKind = "starred" | "archived" | "pinnedRecent";
export const SESSION_FLAG_KINDS: readonly SessionFlagKind[] = ["starred", "archived", "pinnedRecent"];
export interface SessionFlags { starred: string[]; archived: string[]; pinnedRecent: string[] }
export interface SessionFlagChange { kind: SessionFlagKind; ids: string[]; value: boolean }
export function normalizeSessionFlagIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  for (const item of value) if (typeof item === "string" && item.trim()) ids.add(item.trim());
  return [...ids].sort().slice(0, 5000);
}
export function normalizeSessionFlags(value: unknown): SessionFlags {
  const record = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  return { starred: normalizeSessionFlagIds(record.starred), archived: normalizeSessionFlagIds(record.archived), pinnedRecent: normalizeSessionFlagIds(record.pinnedRecent) };
}
export function parseSessionFlagChange(body: unknown): SessionFlagChange | { error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { error: "Expected a JSON object" };
  const record = body as Record<string, unknown>;
  const kind = record.kind;
  if (!SESSION_FLAG_KINDS.includes(kind as SessionFlagKind)) return { error: `kind must be one of ${SESSION_FLAG_KINDS.join(", ")}` };
  const rawIds = record.ids;
  const ids = Array.isArray(rawIds) ? normalizeSessionFlagIds(rawIds) : typeof rawIds === "string" ? normalizeSessionFlagIds([rawIds]) : [];
  if (ids.length === 0) return { error: "ids must name at least one session" };
  if (typeof record.value !== "boolean") return { error: "value must be true or false" };
  return { kind: kind as SessionFlagKind, ids, value: record.value };
}
