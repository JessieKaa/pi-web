import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';
const { normalizeProjectGroups, nextGroupId, assignGroup, removeGroup, filterProjectsByGroup, projectGroupCounts, groupIdFor } = await createJiti(import.meta.url).import('./project-groups.ts');
const a = { id: 'g-aaaaaa', name: 'A', order: 0 }, b = { id: 'g-bbbbbb', name: 'B', order: 1 };
test('normalize validates groups, limits and membership', () => {
  const groups = [a, { ...b, name: ' B ', order: 'bad' }, { ...a }, { id: 'bad', name: 'x' }, { id: 'g-cccccc', name: ' '.repeat(2) }, { id: 'g-dddddd', name: 'x'.repeat(41) }];
  assert.deepEqual(normalizeProjectGroups({ groups, members: { '/a': a.id, relative: a.id, '/bad': 'g-unknown' } }), { groups: [a, b], members: { '/a': a.id } });
  assert.equal(normalizeProjectGroups({ groups: Array.from({ length: 40 }, (_, i) => ({ id: `g-${String(i).padStart(6, '0')}`, name: 'n', order: i })) }).groups.length, 30);
});
test('ids, assignments, removal, filters and counts', () => {
  const groups = [a, b]; for (let i = 0; i < 100; i++) { const id = nextGroupId(groups); assert.match(id, /^g-[a-z0-9]{6,10}$/); assert.ok(!groups.some(g => g.id === id)); groups.push({ id, name: 'x', order: i }); }
  let members = assignGroup({}, '/a', a.id); members = assignGroup(members, '/b', b.id); assert.equal(groupIdFor(members, '/none'), null);
  assert.deepEqual(assignGroup(members, '/a', null), { '/b': b.id });
  assert.deepEqual(removeGroup([a, b], members, a.id), { groups: [b], members: { '/b': b.id } });
  const projects = [{ path: '/a' }, { path: '/b' }, { path: '/c' }];
  assert.deepEqual(filterProjectsByGroup(projects, members, null), projects);
  assert.deepEqual(filterProjectsByGroup(projects, members, a.id), [projects[0]]);
  assert.deepEqual(projectGroupCounts(projects, [a, b], members), { all: 3, [a.id]: 1, [b.id]: 1 });
});
