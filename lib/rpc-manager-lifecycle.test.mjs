import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// A short teardown deadline keeps the hanging-extension cases fast.
process.env.PI_WEB_SESSION_SHUTDOWN_TIMEOUT_MS = "50";
const { AgentSessionWrapper } = await createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
}).import("./rpc-manager.ts");

/** An inner session whose extension teardown never settles, like an MCP child. */
function makeHangingInner() {
  const inner = {
    sessionId: "01a00000-0000-7000-8000-000000000001",
    isBashRunning: false,
    isStreaming: false,
    isCompacting: false,
    extensionRunner: { emit: () => new Promise(() => {}) },
    sessionManager: { getCwd: () => "/tmp" },
    agent: { state: {} },
    getContextUsage: () => null,
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    subscribe: () => () => {},
    disposed: false,
    dispose() { inner.disposed = true; },
  };
  return inner;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("destroy unregisters immediately even when session_shutdown hangs", async () => {
  const inner = makeHangingInner();
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  let unregistered = 0;
  wrapper.onDestroy(() => { unregistered += 1; });

  wrapper.destroy();

  assert.equal(unregistered, 1, "registry removal must not wait for an extension");
  assert.equal(inner.disposed, false, "dispose still waits for the teardown deadline");
  await wait(150);
  assert.equal(inner.disposed, true, "dispose runs after the deadline instead of leaking");
  assert.equal(unregistered, 1, "unregister runs once");
});

test("shutdown settles within the deadline when an extension hangs", async () => {
  const inner = makeHangingInner();
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();

  const startedAt = Date.now();
  await wrapper.shutdown();
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 1_000, `shutdown took ${elapsed}ms`);
  assert.equal(inner.disposed, true);
  assert.equal(wrapper.isAlive(), false);
});

test("a second destroy does not dispose twice", async () => {
  const inner = makeHangingInner();
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  let disposals = 0;
  const dispose = inner.dispose.bind(inner);
  inner.dispose = () => { disposals += 1; dispose(); };

  wrapper.destroy();
  wrapper.destroy();
  await wait(150);

  assert.equal(disposals, 1);
});
