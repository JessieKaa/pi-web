import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';
const { normalizeProjectGroups, nextGroupId, assignGroups, toggleGroup, removeGroup, filterProjectsByGroup, projectGroupCounts, groupIdsFor, isInGroup } = await createJiti(import.meta.url).import('./project-groups.ts');
const a = { id: 'g-aaaaaa', name: 'A', order: 0 }, b = { id: 'g-bbbbbb', name: 'B', order: 1 }, c = { id: 'g-cccccc', name: 'C', order: 2 };
test('normalize validates groups, limits and membership', () => {
  const groups = [a, { ...b, name: ' B ', order: 'bad' }, { ...a }, { id: 'bad', name: 'x' }, { id: 'g-cccccc', name: ' '.repeat(2) }, { id: 'g-dddddd', name: 'x'.repeat(41) }];
  assert.deepEqual(normalizeProjectGroups({ groups, members: { '/a': a.id, relative: a.id, '/bad': 'g-unknown' } }), { groups: [a, b], members: { '/a': [a.id] } });
  assert.equal(normalizeProjectGroups({ groups: Array.from({ length: 40 }, (_, i) => ({ id: `g-${String(i).padStart(6, '0')}`, name: 'n', order: i })) }).groups.length, 30);
});
test('normalize migrates single-group membership and keeps multi-group sets deterministic', () => {
  const legacy = normalizeProjectGroups({ groups: [a, b, c], members: { '/legacy': b.id } });
  assert.deepEqual(legacy.members, { '/legacy': [b.id] }, 'a v1 string becomes a one-element list');
  const mixed = normalizeProjectGroups({
    groups: [a, b, c],
    members: {
      '/multi': [c.id, a.id, c.id, 'g-unknown', 7],
      '/empty': [],
      '/bad': 'g-unknown',
    },
  });
  assert.deepEqual(mixed.members, { '/multi': [a.id, c.id] }, 'unknown ids drop, duplicates collapse, order follows group order');
  // The same membership built in a different insertion order serializes identically.
  assert.equal(
    JSON.stringify(normalizeProjectGroups({ groups: [a, b], members: { '/p': [b.id, a.id] } })),
    JSON.stringify(normalizeProjectGroups({ groups: [a, b], members: { '/p': [a.id, b.id] } })),
  );
  // Groups themselves normalize to tab order, so the store is byte-stable.
  assert.deepEqual(normalizeProjectGroups({ groups: [c, a, b] }).groups.map((group) => group.id), [a.id, b.id, c.id]);
});
test('ids, assignments, removal, filters and counts', () => {
  const groups = [a, b]; for (let i = 0; i < 100; i++) { const id = nextGroupId(groups); assert.match(id, /^g-[a-z0-9]{6,10}$/); assert.ok(!groups.some(g => g.id === id)); groups.push({ id, name: 'x', order: i }); }
  let members = assignGroups({}, '/a', [a.id]);
  members = assignGroups(members, '/b', [b.id]);
  assert.deepEqual(groupIdsFor(members, '/none'), []);
  assert.equal(isInGroup(members, '/a', b.id), false);
  assert.deepEqual(assignGroups(members, '/a', []), { '/b': [b.id] }, 'an empty set removes the project');
  // toggleGroup adds, is idempotent on the second call, and keeps other labels.
  const both = toggleGroup(members, '/a', b.id);
  assert.deepEqual(both['/a'], [a.id, b.id]);
  assert.deepEqual(toggleGroup(both, '/a', b.id), members);
  assert.deepEqual(assignGroups(members, '/b', [a.id, a.id]), { '/a': [a.id], '/b': [a.id] }, 'duplicates collapse on assignment');
  // Deleting a group strips only that label and keeps the others.
  assert.deepEqual(removeGroup([a, b, c], { '/x': [a.id, c.id], '/y': [a.id] }, a.id), { groups: [b, c], members: { '/x': [c.id] } });
  const projects = [{ path: '/a' }, { path: '/b' }, { path: '/c' }];
  const labels = { '/a': [a.id], '/b': [a.id, b.id], '/c': [b.id] };
  assert.deepEqual(filterProjectsByGroup(projects, labels, null), projects);
  assert.deepEqual(filterProjectsByGroup(projects, labels, a.id), [projects[0], projects[1]]);
  assert.deepEqual(filterProjectsByGroup(projects, labels, b.id), [projects[1], projects[2]]);
  const counts = projectGroupCounts(projects, [a, b], labels);
  assert.deepEqual(counts, { all: 3, [a.id]: 2, [b.id]: 2 });
  assert.ok(counts[a.id] + counts[b.id] > counts.all, 'tags count once per group, so the sum can exceed all');
});
