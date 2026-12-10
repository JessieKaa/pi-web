import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// A small cap keeps the fake registry readable; the wrapper reads it at import.
process.env.PI_WEB_MAX_IDLE_SESSIONS = "2";
const { evictSessionsOverCap } = await createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
}).import("./rpc-manager.ts");

function fakeWrapper({ running = false, leased = false, shuttingDown = false, lastUsedAt = 0 } = {}) {
  return {
    isAlive: () => true,
    isRunning: () => running,
    hasActiveSessionLease: () => leased,
    isShuttingDown: () => shuttingDown,
    idleSince: lastUsedAt,
    shutdownCalls: 0,
    shutdown() { this.shutdownCalls += 1; return Promise.resolve(); },
  };
}

function withRegistry(wrappers, run) {
  const previous = globalThis.__piSessions;
  const registry = new Map(Object.entries(wrappers).map(([id, wrapper]) => [id, wrapper]));
  globalThis.__piSessions = registry;
  return Promise.resolve(run(registry)).finally(() => {
    if (previous === undefined) delete globalThis.__piSessions;
    else globalThis.__piSessions = previous;
  });
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("wrappers beyond the cap are shut down oldest first", () => withRegistry({
  a: fakeWrapper({ lastUsedAt: 1 }),
  b: fakeWrapper({ lastUsedAt: 2 }),
  c: fakeWrapper({ lastUsedAt: 3 }),
}, async (registry) => {
  const evicted = evictSessionsOverCap();
  await settle();
  // cap 2 = keep 2 wrappers at most, so the two oldest go.
  assert.deepEqual(evicted, ["a", "b"]);
  assert.equal(registry.get("a").shutdownCalls, 1);
  assert.equal(registry.get("b").shutdownCalls, 1);
  assert.equal(registry.get("c").shutdownCalls, 0);
}));

test("a running, leased, or tearing-down wrapper is skipped", () => withRegistry({
  busy: fakeWrapper({ lastUsedAt: 1, running: true }),
  watched: fakeWrapper({ lastUsedAt: 2, leased: true }),
  closing: fakeWrapper({ lastUsedAt: 3, shuttingDown: true }),
  warmA: fakeWrapper({ lastUsedAt: 4 }),
  warmB: fakeWrapper({ lastUsedAt: 5 }),
  warmC: fakeWrapper({ lastUsedAt: 6 }),
}, async (registry) => {
  const evicted = evictSessionsOverCap();
  await settle();
  // cap 2 means "keep 2 wrappers in total", so two of the three idle ones go.
  assert.deepEqual(evicted, ["warmA", "warmB"]);
  assert.equal(registry.get("busy").shutdownCalls, 0);
  assert.equal(registry.get("watched").shutdownCalls, 0);
  assert.equal(registry.get("closing").shutdownCalls, 0);
}));

test("the session being created is kept even when it is the oldest", () => withRegistry({
  fresh: fakeWrapper({ lastUsedAt: 1 }),
  other: fakeWrapper({ lastUsedAt: 2 }),
  third: fakeWrapper({ lastUsedAt: 3 }),
  fourth: fakeWrapper({ lastUsedAt: 4 }),
}, async (registry) => {
  const evicted = evictSessionsOverCap("fresh");
  await settle();
  assert.deepEqual(evicted, ["other", "third"]);
  assert.equal(registry.get("fresh").shutdownCalls, 0);
}));
