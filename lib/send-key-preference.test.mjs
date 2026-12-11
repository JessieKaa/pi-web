import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';

const {
  SEND_KEY_STORAGE_KEY,
  parseSendKeyMode,
  readSendKeyMode,
  writeSendKeyMode,
} = await createJiti(import.meta.url).import('./send-key-preference.ts');

function storage(initial = {}) {
  const values = { ...initial };
  return {
    values,
    getItem(key) { return key in values ? values[key] : null; },
    setItem(key, value) { values[key] = value; },
  };
}

test('send key mode parses only known modes', () => {
  assert.equal(parseSendKeyMode('enter'), 'enter');
  assert.equal(parseSendKeyMode('ctrl-enter'), 'ctrl-enter');
  for (const value of [null, '', 'ctrl', 'shift-enter', 1, {}]) {
    assert.equal(parseSendKeyMode(value), null);
  }
});

test('send key preference defaults to Enter and round-trips through storage', () => {
  const store = storage();
  assert.equal(readSendKeyMode(store), 'enter');
  writeSendKeyMode('ctrl-enter', store);
  assert.equal(store.values[SEND_KEY_STORAGE_KEY], 'ctrl-enter');
  assert.equal(readSendKeyMode(store), 'ctrl-enter');
  writeSendKeyMode('enter', store);
  assert.equal(readSendKeyMode(store), 'enter');
});

test('blocked storage falls back safely', () => {
  const blocked = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
  };
  assert.equal(readSendKeyMode(blocked), 'enter');
  assert.doesNotThrow(() => writeSendKeyMode('ctrl-enter', blocked));
});
