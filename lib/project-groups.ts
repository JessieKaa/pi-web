export interface ProjectGroup { id: string; name: string; order: number }
/**
 * Membership is many-to-many: a project carries any number of group labels.
 * Values are deduplicated, restricted to existing group ids, and ordered by
 * group order so a write stays byte-stable for unchanged membership.
 */
export interface ProjectGroups { groups: ProjectGroup[]; members: Record<string, string[]> }
export const MAX_PROJECT_GROUPS = 30;
export const MAX_GROUP_NAME_LENGTH = 40;
export const GROUP_ID_PATTERN = /^g-[a-z0-9]{6,12}$/;
export const isAbsoluteProjectPath = (path: string) => path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(path) || /^\\\\[^\\]+\\[^\\]+/.test(path);

function membershipIds(raw: unknown): unknown[] {
  // Legacy stores hold one group id per project; read both shapes so a v1 file
  // (or a backup restored over a newer store) still loads.
  return Array.isArray(raw) ? raw : [raw];
}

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
  const orderById = new Map(groups.map((group) => [group.id, group.order]));
  const members: Record<string, string[]> = {};
  if (record.members && typeof record.members === "object" && !Array.isArray(record.members)) {
    for (const [path, raw] of Object.entries(record.members)) {
      if (!isAbsoluteProjectPath(path)) continue;
      const kept = new Set<string>();
      for (const id of membershipIds(raw)) {
        if (typeof id === "string" && ids.has(id)) kept.add(id);
      }
      if (kept.size === 0) continue;
      members[path] = [...kept].sort((left, right) =>
        (orderById.get(left)! - orderById.get(right)!) || (left < right ? -1 : left > right ? 1 : 0),
      );
    }
  }
  // Deterministic tab order regardless of the order the ids arrived in, so an
  // unchanged store round-trips byte for byte.
  const ordered = groups
    .map((group, index) => ({ group, index }))
    .sort((left, right) => left.group.order - right.group.order
      || (left.group.id < right.group.id ? -1 : left.group.id > right.group.id ? 1 : 0)
      || left.index - right.index)
    .map(({ group }) => group);
  return { groups: ordered, members };
}
export function nextGroupId(existing: readonly ProjectGroup[]): string {
  const ids = new Set(existing.map(group => group.id));
  let id: string;
  do { id = `g-${Math.random().toString(36).slice(2, 12).padEnd(10, "0")}`; } while (ids.has(id));
  return id;
}
export function groupIdsFor(members: Record<string, string[]>, path: string): string[] {
  return Object.hasOwn(members, path) ? [...members[path]] : [];
}
export function isInGroup(members: Record<string, string[]>, path: string, groupId: string): boolean {
  return Object.hasOwn(members, path) && members[path].includes(groupId);
}
export function assignGroups(members: Record<string, string[]>, path: string, groupIds: readonly string[]): Record<string, string[]> {
  const next = { ...members };
  const unique = [...new Set(groupIds)];
  if (unique.length === 0) delete next[path]; else next[path] = unique;
  return next;
}
export function toggleGroup(members: Record<string, string[]>, path: string, groupId: string): Record<string, string[]> {
  const current = groupIdsFor(members, path);
  return assignGroups(members, path, current.includes(groupId)
    ? current.filter((id) => id !== groupId)
    : [...current, groupId]);
}
export function removeGroup(groups: readonly ProjectGroup[], members: Record<string, string[]>, id: string): ProjectGroups {
  const nextMembers: Record<string, string[]> = {};
  for (const [path, ids] of Object.entries(members)) {
    const kept = ids.filter((groupId) => groupId !== id);
    if (kept.length > 0) nextMembers[path] = kept;
  }
  return { groups: groups.filter(group => group.id !== id), members: nextMembers };
}
export function filterProjectsByGroup<T extends { path: string }>(projects: readonly T[], members: Record<string, string[]>, activeGroupId: string | null): T[] {
  return activeGroupId === null ? [...projects] : projects.filter(project => isInGroup(members, project.path, activeGroupId));
}
export function projectGroupCounts(projects: readonly { path: string }[], groups: readonly ProjectGroup[], members: Record<string, string[]>): { all: number } & Record<string, number> {
  const counts: { all: number } & Record<string, number> = { all: projects.length };
  for (const group of groups) counts[group.id] = 0;
  // A project in two groups counts once per group, so the group total can
  // legitimately exceed `all`.
  for (const project of projects) {
    for (const id of groupIdsFor(members, project.path)) {
      if (Object.hasOwn(counts, id) && id !== "all") counts[id]++;
    }
  }
  return counts;
}
