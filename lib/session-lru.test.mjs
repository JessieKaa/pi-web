import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { DEFAULT_MAX_IDLE_SESSIONS, resolveMaxIdleSessions, selectSessionsToEvict } =
  await createJiti(import.meta.url).import("./session-lru.ts");

const idle = (id, lastUsedAt, extra = {}) => ({
  id, lastUsedAt, running: false, leased: false, shuttingDown: false, ...extra,
});

test("the cap defaults to eight and validates its input", () => {
  assert.equal(DEFAULT_MAX_IDLE_SESSIONS, 8);
  assert.equal(resolveMaxIdleSessions(undefined), 8);
  assert.equal(resolveMaxIdleSessions(""), 8);
  assert.equal(resolveMaxIdleSessions("3"), 3);
  assert.equal(resolveMaxIdleSessions("0"), 0, "0 disables the bound");
  assert.equal(resolveMaxIdleSessions("-1"), 8);
  assert.equal(resolveMaxIdleSessions("many"), 8);
  assert.equal(resolveMaxIdleSessions("2.5"), 8);
});

test("nothing is evicted at or below the cap", () => {
  const candidates = [idle("a", 1), idle("b", 2), idle("c", 3)];
  assert.deepEqual(selectSessionsToEvict(candidates, 3), []);
  assert.deepEqual(selectSessionsToEvict(candidates, 8), []);
});

test("a zero cap evicts every idle wrapper; a negative cap disables the bound", () => {
  const candidates = [idle("a", 1), idle("b", 2)];
  assert.deepEqual(selectSessionsToEvict(candidates, 0), ["a", "b"]);
  assert.deepEqual(selectSessionsToEvict(candidates, -1), []);
});

test("the least recently used idle wrappers go first", () => {
  const candidates = [idle("oldest", 10), idle("newest", 40), idle("middle", 20)];
  assert.deepEqual(selectSessionsToEvict(candidates, 2), ["oldest"]);
  assert.deepEqual(selectSessionsToEvict(candidates, 1), ["oldest", "middle"]);
});

test("running, leased, and tearing-down wrappers are never evicted", () => {
  const candidates = [
    idle("busy", 1, { running: true }),
    idle("watched", 2, { leased: true }),
    idle("closing", 3, { shuttingDown: true }),
    idle("warm", 4),
  ];
  assert.deepEqual(selectSessionsToEvict(candidates, 0), ["warm"], "only the idle one goes");
  assert.deepEqual(selectSessionsToEvict(candidates, 1), [], "only one idle candidate remains");
  assert.deepEqual(selectSessionsToEvict([...candidates, idle("stale", 5)], 1), ["warm"]);
});

test("the wrapper being created is kept", () => {
  const candidates = [idle("existing", 10), idle("new", 99)];
  assert.deepEqual(selectSessionsToEvict(candidates, 1, { keepId: "new" }), []);
  assert.deepEqual(selectSessionsToEvict(candidates, 0, { keepId: "new" }), ["existing"]);
});

test("ties break deterministically by id", () => {
  const candidates = [idle("b", 5), idle("a", 5)];
  assert.deepEqual(selectSessionsToEvict(candidates, 1), ["a"]);
});
