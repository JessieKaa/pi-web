import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJiti } from 'jiti';
const { normalizeUiState, readUiState, writeUiState, updateUiState, getUiStatePath } = await createJiti(import.meta.url).import('./ui-state.ts');
test('normalization and private round trip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-state-')); try {
    const path = getUiStatePath(dir); const value = { sessionFlags: { starred: [' b ', 'a', 'a'] }, projectGroups: { groups: [{ id: 'g-abcdef', name: ' group ', order: 0 }], members: { '/p': 'g-abcdef' } } };
    const expected = normalizeUiState(value); assert.deepEqual(expected.sessionFlags.starred, ['a', 'b']);
    assert.deepEqual(writeUiState(value, path), expected); assert.deepEqual(readUiState(path), expected); assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(path)).version, 2);
    assert.deepEqual(JSON.parse(readFileSync(path)).projectGroups.members, { '/p': ['g-abcdef'] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('older stores default the preference and unrelated updates preserve it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-state-cwd-'));
  try {
    const path = getUiStatePath(dir);
    writeFileSync(path, JSON.stringify({ version: 1, sessionFlags: { starred: ['x'] } }));
    assert.deepEqual(readUiState(path).newTaskCwd, { mode: 'follow-selection' });
    await updateUiState(state => ({ state: { ...state, newTaskCwd: { mode: 'configured', cwd: '/tmp' } }, result: null }), path);
    await updateUiState(state => ({ state: { ...state, sessionFlags: { ...state.sessionFlags, archived: ['y'] } }, result: null }), path);
    assert.deepEqual(readUiState(path).newTaskCwd, { mode: 'configured', cwd: '/tmp' });
    assert.deepEqual(readUiState(path).sessionFlags.starred, ['x']);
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
    await Promise.all([flags(), groups()]); const state = readUiState(path); assert.deepEqual(state.sessionFlags.starred, ['x']); assert.deepEqual(state.projectGroups.members['/p'], ['g-abcdef']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unreadable store makes mutations fail instead of being reset to defaults", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-ui-state-bad-"));
  const path = join(dir, "pi-web-ui-state.json");
  writeFileSync(path, "{ not json", { mode: 0o600 });
  try {
    await assert.rejects(
      updateUiState((state) => ({ state, result: null }), path),
      /JSON|Unexpected|invalid/i,
    );
    assert.equal(readFileSync(path, "utf8"), "{ not json", "the unreadable file is left untouched");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a corrupt legacy file is not migrated over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-ui-state-legacy-"));
  const legacy = join(dir, "pi-web-session-flags.json");
  const path = join(dir, "pi-web-ui-state.json");
  writeFileSync(legacy, "{ broken", { mode: 0o600 });
  try {
    await assert.rejects(updateUiState((state) => ({ state, result: null }), path));
    assert.equal(existsSync(path), false, "no empty store is published");
    assert.equal(readFileSync(legacy, "utf8"), "{ broken", "the legacy copy is kept");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every replacing write keeps a rotating backup of the previous state', async () => {
  const { existsSync: exists, readdirSync } = await import('node:fs');
  const listBackups = (root) => {
    const backupDir = join(root, 'pi-web-backups');
    return exists(backupDir) ? readdirSync(backupDir) : [];
  };
  const dir = mkdtempSync(join(tmpdir(), 'ui-state-bak-')); try {
    const path = getUiStatePath(dir);
    // No backup for the first write: there is nothing to lose yet.
    writeUiState({ sessionFlags: { starred: ['a'] } }, path);
    assert.deepEqual(listBackups(dir), []);
    writeUiState({ sessionFlags: { starred: ['a', 'b'] } }, path);
    const backups = listBackups(dir);
    assert.equal(backups.length, 1);
    const saved = JSON.parse(readFileSync(join(dir, 'pi-web-backups', backups[0]), 'utf8'));
    assert.deepEqual(saved.sessionFlags.starred, ['a'], 'the copy is the pre-write content');
    // An identical write does not create noise.
    writeUiState({ sessionFlags: { starred: ['a', 'b'] } }, path);
    assert.equal(listBackups(dir).length, 1);
    // The newest 20 survive.
    for (let i = 0; i < 25; i++) writeUiState({ sessionFlags: { starred: [`s${i}`] } }, path);
    assert.equal(listBackups(dir).length, 20);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a v1 store with single-group assignments reads as tags and upgrades on write', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-state-groups-'));
  try {
    const path = getUiStatePath(dir);
    writeFileSync(path, JSON.stringify({
      version: 1,
      sessionFlags: { starred: ['x'] },
      projectGroups: { groups: [{ id: 'g-abcdef', name: 'A', order: 0 }], members: { '/legacy': 'g-abcdef' } },
    }));
    assert.deepEqual(readUiState(path).projectGroups.members, { '/legacy': ['g-abcdef'] });
    await updateUiState((state) => ({
      state: { ...state, projectGroups: { ...state.projectGroups, members: { ...state.projectGroups.members, '/legacy': ['g-abcdef', 'g-abcdef'] } } },
      result: null,
    }), path);
    const onDisk = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(onDisk.version, 2);
    assert.deepEqual(onDisk.projectGroups.members, { '/legacy': ['g-abcdef'] });
    // Restoring an old backup (the v1 shape) still loads: normalize accepts both.
    const backups = readdirSync(join(dir, 'pi-web-backups'));
    assert.equal(backups.length, 1);
    writeFileSync(path, readFileSync(join(dir, 'pi-web-backups', backups[0])));
    assert.deepEqual(readUiState(path).projectGroups.members, { '/legacy': ['g-abcdef'] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
