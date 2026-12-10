import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJiti } from 'jiti';
const { normalizeUiState, readUiState, writeUiState, updateUiState, getUiStatePath } = await createJiti(import.meta.url).import('./ui-state.ts');
test('normalization and private round trip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-state-')); try {
    const path = getUiStatePath(dir); const value = { sessionFlags: { starred: [' b ', 'a', 'a'] }, projectGroups: { groups: [{ id: 'g-abcdef', name: ' group ', order: 0 }], members: { '/p': 'g-abcdef' } } };
    const expected = normalizeUiState(value); assert.deepEqual(expected.sessionFlags.starred, ['a', 'b']);
    assert.deepEqual(writeUiState(value, path), expected); assert.deepEqual(readUiState(path), expected); assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(path)).version, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('legacy migration removes legacy and never recreates it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-state-')); try {
    const legacy = join(dir, 'pi-web-session-flags.json'), path = getUiStatePath(dir);
    writeFileSync(legacy, JSON.stringify({ version: 1, starred: ['x'] }));
    assert.deepEqual(readUiState(path).sessionFlags.starred, ['x']); assert.ok(existsSync(path)); assert.ok(!existsSync(legacy));
    readUiState(path); assert.ok(!existsSync(legacy));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('updates preserve flags and groups, including concurrent calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-state-')); try {
    const path = getUiStatePath(dir);
    const flags = () => updateUiState(state => ({ state: { ...state, sessionFlags: { ...state.sessionFlags, starred: ['x'] } }, result: 'flags' }), path);
    const groups = () => updateUiState(state => ({ state: { ...state, projectGroups: { groups: [{ id: 'g-abcdef', name: 'A', order: 0 }], members: { '/p': 'g-abcdef' } } }, result: 'groups' }), path);
    assert.equal(await flags(), 'flags'); assert.equal(await groups(), 'groups');
    await Promise.all([flags(), groups()]); const state = readUiState(path); assert.deepEqual(state.sessionFlags.starred, ['x']); assert.equal(state.projectGroups.members['/p'], 'g-abcdef');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
