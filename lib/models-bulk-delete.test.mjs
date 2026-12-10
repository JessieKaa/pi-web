import assert from "node:assert/strict";
import test from "node:test";
import { isModelListSnapshot, removeModelIndexes, selectedIndexesToRemove } from "./models-bulk-delete.ts";

test("selected model indexes are unique and descending", () => {
  assert.deepEqual(selectedIndexesToRemove([1, 4, 0, 1, 3], 5), [4, 3, 1, 0]);
  assert.deepEqual(selectedIndexesToRemove(new Set([0, 2, 1]), 3), [2, 1, 0]);
});

test("descending removal deletes the original indexes without shifting targets", () => {
  assert.deepEqual(removeModelIndexes(["a", "b", "c", "d", "e"], [1, 3, 2]), ["a", "e"]);
  assert.deepEqual(removeModelIndexes(["a", "b", "c"], [0, 2, 0]), ["b"]);
});

test("out-of-range and non-integer model indexes are ignored", () => {
  const invalid = [-1, 3, 99, 1.5, NaN, Infinity];
  assert.deepEqual(selectedIndexesToRemove(invalid, 3), []);
  assert.deepEqual(removeModelIndexes(["a", "b", "c"], [...invalid, 1]), ["a", "c"]);
});

test("retained model order, identity, and every field are preserved without mutation", () => {
  const first = Object.freeze({ id: "duplicate", compat: { supportsStore: false }, custom: "keep" });
  const middle = Object.freeze({ id: "duplicate", name: "Remove by index, not id" });
  const last = Object.freeze({ id: "last", headers: { "X-Keep": "yes" }, cost: { input: 1 } });
  const models = Object.freeze([first, middle, last]);
  const remaining = removeModelIndexes(models, [1]);
  assert.deepEqual(remaining, [first, last]);
  assert.equal(remaining[0], first);
  assert.equal(remaining[1], last);
  assert.deepEqual(models, [first, middle, last]);
});

test("empty model selection preserves the list and empty models stay empty", () => {
  const models = ["a", "b"];
  assert.deepEqual(selectedIndexesToRemove([], models.length), []);
  assert.deepEqual(removeModelIndexes(models, []), models);
  assert.deepEqual(removeModelIndexes([], [0]), []);
  assert.deepEqual(removeModelIndexes(models, [0, 1]), []);
});

test("a pending deletion only applies to the exact list snapshot it was opened on", () => {
  const original = ["blank", "a", "b"];
  const normalized = ["a", "b"]; // save normalization removes the blank row
  assert.equal(isModelListSnapshot(original, original), true);
  assert.equal(isModelListSnapshot(normalized, original), false, "index 1 now names a different model");
  assert.equal(isModelListSnapshot(undefined, original), false);
});
