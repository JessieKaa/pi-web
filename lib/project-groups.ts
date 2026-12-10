export interface ProjectGroup { id: string; name: string; order: number }
export interface ProjectGroups { groups: ProjectGroup[]; members: Record<string, string> }
export const MAX_PROJECT_GROUPS = 30;
export const MAX_GROUP_NAME_LENGTH = 40;
export const GROUP_ID_PATTERN = /^g-[a-z0-9]{6,12}$/;
export const isAbsoluteProjectPath = (path: string) => path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(path) || /^\\\\[^\\]+\\[^\\]+/.test(path);

export function normalizeProjectGroups(value: unknown): ProjectGroups {
  const record = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const groups: ProjectGroup[] = [];
  const ids = new Set<string>();
  if (Array.isArray(record.groups)) for (const item of record.groups) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const { id, name, order } = item;
    if (typeof id !== "string" || !GROUP_ID_PATTERN.test(id) || ids.has(id) || typeof name !== "string" || !name.trim() || name.trim().length > MAX_GROUP_NAME_LENGTH) continue;
    ids.add(id);
    groups.push({ id, name: name.trim(), order: Number.isInteger(order) ? order : groups.length });
    if (groups.length === MAX_PROJECT_GROUPS) break;
  }
  const members: Record<string, string> = {};
  if (record.members && typeof record.members === "object" && !Array.isArray(record.members)) {
    for (const [path, id] of Object.entries(record.members)) {
      if (isAbsoluteProjectPath(path) && typeof id === "string" && ids.has(id)) members[path] = id;
    }
  }
  return { groups, members };
}
export function nextGroupId(existing: readonly ProjectGroup[]): string {
  const ids = new Set(existing.map(group => group.id));
  let id: string;
  do { id = `g-${Math.random().toString(36).slice(2, 12).padEnd(10, "0")}`; } while (ids.has(id));
  return id;
}
export function groupIdFor(members: Record<string, string>, path: string): string | null { return Object.hasOwn(members, path) ? members[path] : null; }
export function assignGroup(members: Record<string, string>, path: string, groupId: string | null): Record<string, string> {
  const next = { ...members };
  if (groupId === null) delete next[path]; else next[path] = groupId;
  return next;
}
export function removeGroup(groups: readonly ProjectGroup[], members: Record<string, string>, id: string): ProjectGroups {
  return { groups: groups.filter(group => group.id !== id), members: Object.fromEntries(Object.entries(members).filter(([, groupId]) => groupId !== id)) };
}
export function filterProjectsByGroup<T extends { path: string }>(projects: readonly T[], members: Record<string, string>, activeGroupId: string | null): T[] {
  return activeGroupId === null ? [...projects] : projects.filter(project => groupIdFor(members, project.path) === activeGroupId);
}
export function projectGroupCounts(projects: readonly { path: string }[], groups: readonly ProjectGroup[], members: Record<string, string>): { all: number } & Record<string, number> {
  const counts: { all: number } & Record<string, number> = { all: projects.length };
  for (const group of groups) counts[group.id] = 0;
  for (const project of projects) { const id = groupIdFor(members, project.path); if (id && Object.hasOwn(counts, id) && id !== "all") counts[id]++; }
  return counts;
}
