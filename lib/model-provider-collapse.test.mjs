import assert from "node:assert/strict";
import test from "node:test";
import { MODEL_PROVIDER_COLLAPSE_KEY, readCollapsedModelProviders, toggleCollapsedModelProvider, writeCollapsedModelProviders } from "./model-provider-collapse.ts";

test("provider collapse defaults expanded and persists independent groups", () => {
  const values = new Map();
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  assert.deepEqual(readCollapsedModelProviders(storage), []);
  let collapsed = toggleCollapsedModelProvider([], "one");
  collapsed = toggleCollapsedModelProvider(collapsed, "two");
  writeCollapsedModelProviders(storage, collapsed);
  assert.deepEqual(readCollapsedModelProviders(storage), ["one", "two"]);
  assert.deepEqual(toggleCollapsedModelProvider(collapsed, "one"), ["two"]);
  values.set(MODEL_PROVIDER_COLLAPSE_KEY, '["one",3,"one"]');
  assert.deepEqual(readCollapsedModelProviders(storage), ["one"]);
  values.set(MODEL_PROVIDER_COLLAPSE_KEY, "broken");
  assert.deepEqual(readCollapsedModelProviders(storage), []);
  assert.deepEqual(readCollapsedModelProviders({ getItem() { throw Error(); } }), []);
  assert.doesNotThrow(() => writeCollapsedModelProviders({ setItem() { throw Error(); } }, collapsed));
});
