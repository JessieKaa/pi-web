import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';
const { normalizeNewTaskCwd, resolveNewTaskCwd } = await createJiti(import.meta.url).import('./new-task-cwd.ts');
test('normalizes malformed preferences and trims configured paths', () => {
  for (const value of [null, {}, { mode: 'configured' }, { mode: 'configured-fallback', cwd: ' ' }, { mode: 'bad', cwd: '/x' }]) assert.deepEqual(normalizeNewTaskCwd(value), { mode: 'follow-selection' });
  assert.deepEqual(normalizeNewTaskCwd({ mode: 'configured', cwd: ' /x ' }), { mode: 'configured', cwd: '/x' });
});
test('resolves the specified precedence for all modes', () => {
  const args = { selectedCwd: '/selected', firstProjectCwd: '/first', activeCwd: '/active' };
  assert.equal(resolveNewTaskCwd({ ...args, preference: { mode: 'configured', cwd: '/config' } }), '/config');
  assert.equal(resolveNewTaskCwd({ ...args, preference: { mode: 'configured-fallback', cwd: '/config' } }), '/selected');
  assert.equal(resolveNewTaskCwd({ ...args, selectedCwd: null, preference: { mode: 'configured-fallback', cwd: '/config' } }), '/first');
  assert.equal(resolveNewTaskCwd({ preference: { mode: 'configured-fallback', cwd: '/config' }, activeCwd: '/active' }), '/config');
  assert.equal(resolveNewTaskCwd({ preference: { mode: 'follow-selection' }, activeCwd: '/active' }), '/active');
  assert.equal(resolveNewTaskCwd({ preference: { mode: 'configured' }, selectedCwd: '/selected' }), '/selected');
  assert.equal(resolveNewTaskCwd({ preference: { mode: 'follow-selection' } }), undefined);
});
