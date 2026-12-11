export type NewTaskCwdMode = "follow-selection" | "configured" | "configured-fallback";
export type NewTaskCwdPreference = { mode: NewTaskCwdMode; cwd?: string };

export function normalizeNewTaskCwd(value: unknown): NewTaskCwdPreference {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const cwd = typeof record.cwd === "string" ? record.cwd.trim() : "";
  if ((record.mode === "configured" || record.mode === "configured-fallback") && cwd) return { mode: record.mode, cwd };
  return { mode: "follow-selection" };
}

export function resolveNewTaskCwd({ preference, selectedCwd, firstProjectCwd, activeCwd }: {
  preference: NewTaskCwdPreference; selectedCwd?: string | null; firstProjectCwd?: string | null; activeCwd?: string | null;
}): string | undefined {
  const normalized = normalizeNewTaskCwd(preference);
  if (normalized.mode === "configured") return normalized.cwd;
  return selectedCwd ?? firstProjectCwd ?? (normalized.mode === "configured-fallback" ? normalized.cwd : undefined) ?? activeCwd ?? undefined;
}
