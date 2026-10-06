/**
 * End-to-end wiring test: the REAL AgentSessionWrapper (real pendingPromptCount
 * accounting, real prompt_done/prompt_error emission) driving the subagent
 * notification coordinator. Review P2-5: the fake-wrapper unit tests and the
 * real-SDK matrix both stub getPromptInFlight() as 0, so the wrapper's counter
 * contract with the coordinator was previously unpinned — the exact blind spot
 * that hid the preflight-rejection latch bug (P2-1).
 *
 * The inner session is a controllable double; everything between the
 * coordinator and the wrapper is production code.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const {
  enqueueSubagentCompletion,
  getPendingSubagentNotificationCount,
  resetSubagentNotificationsForTests,
} = await jiti.import("./subagent-notifications.ts");

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

function makeInner() {
  const listeners = new Set();
  const inner = {
    sent: [],
    streaming: false,
    compacting: false,
    isBashRunning: false,
    get isStreaming() {
      return this.streaming;
    },
    get isCompacting() {
      return this.compacting;
    },
    get isIdle() {
      return !this.streaming && !this.compacting;
    },
    extensionRunner: {},
    sessionManager: { getCwd: () => "/tmp" },
    agent: { state: {} },
    getContextUsage: () => null,
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    fire(event) {
      for (const listener of [...listeners]) listener(event);
    },
    sendCustomMessage: async (message, options) => {
      inner.sent.push({ message, options });
    },
    prompt: null, // installed per scenario
    dispose() {},
  };
  return inner;
}

function makeRun(parentSessionId, overrides = {}) {
  return {
    sessionId: `child-${parentSessionId}`,
    sessionPath: "/tmp/child.jsonl",
    parentSessionId,
    parentToolCallId: "tool-call",
    profile: "explore",
    description: "probe",
    task: "probe",
    runInBackground: true,
    status: "completed",
    createdAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    result: "done",
    ...overrides,
  };
}

function makeDeps(wrapper, parentSessionId) {
  const claims = new Set();
  const keyOf = (run) => `${run.sessionId}\0${run.completedAt ?? ""}`;
  return {
    deps: {
      getSession: (id) => (id === parentSessionId ? wrapper : undefined),
      resolveSessionPath: async () => "/tmp/parent.jsonl",
      reopenSession: async () => {
        throw new Error("reopen must not be called while the wrapper is alive");
      },
      isResultClaimed: (run) => claims.has(keyOf(run)),
      claimResult: (run) => claims.add(keyOf(run)),
      isSessionDeleting: () => false,
    },
    claims,
  };
}

test("real wrapper: a completion queued during a prompt is delivered once the run settles", async (t) => {
  resetSubagentNotificationsForTests();
  const inner = makeInner();
  let resolvePrompt;
  inner.prompt = (_message, options) => {
    options.preflightResult(true);
    inner.streaming = true;
    inner.fire({ type: "agent_start" });
    return new Promise((resolve) => {
      resolvePrompt = resolve;
    });
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.start();

  const prompting = wrapper.send({ type: "prompt", message: "work" });
  await tick();
  assert.equal(wrapper.getPromptInFlight(), 1, "the real counter covers the run window");

  const { deps } = makeDeps(wrapper, "parent-A");
  enqueueSubagentCompletion(makeRun("parent-A"), deps);
  await tick(60);
  assert.equal(inner.sent.length, 0, "no send while the real wrapper counts a prompt");

  inner.streaming = false;
  inner.fire({ type: "agent_settled" });
  resolvePrompt();
  await prompting;
  await tick(60);
  assert.equal(inner.sent.length, 1, "the wrapper's real prompt_done re-arms the flush");
  assert.equal(inner.sent[0].message.details.batch, true);
  assert.equal(getPendingSubagentNotificationCount("parent-A"), 0);
});

test("real wrapper: preflight rejection emits no event; the re-check timer still delivers", async (t) => {
  resetSubagentNotificationsForTests();
  const inner = makeInner();
  let releaseRejection;
  inner.prompt = (_message, options) =>
    new Promise((_resolve, reject) => {
      // Mirrors the SDK: preflightResult(false) is followed by a rejection and
      // no agent events; rpc-manager emits prompt_done only after acceptance.
      // The test holds the rejection so the in-flight window is observable.
      releaseRejection = () => {
        options.preflightResult(false);
        reject(new Error("Authentication failed"));
      };
    });
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.start();

  const { deps } = makeDeps(wrapper, "parent-B");
  // The completion lands while the doomed prompt is still inside preflight.
  const rejecting = assert.rejects(
    wrapper.send({ type: "prompt", message: "work" }),
    /Authentication failed/,
  );
  await tick();
  assert.equal(wrapper.getPromptInFlight(), 1);
  enqueueSubagentCompletion(makeRun("parent-B"), deps);

  // Hold the rejection so the first flushes fire while the prompt is genuinely
  // still in flight: they must bail and rely on the FLUSH_RECHECK_MS safety net.
  await tick(60);
  assert.equal(inner.sent.length, 0, "busy: the enqueue-armed flush bailed");
  await tick(300);
  assert.equal(inner.sent.length, 0, "still busy: the first safety-net re-check bailed too");

  releaseRejection();
  await rejecting;
  await tick(60);
  assert.equal(wrapper.getPromptInFlight(), 0, "the real counter unwinds on rejection");
  assert.equal(inner.sent.length, 0, "no event fires on preflight rejection, so nothing delivers yet");

  await tick(300); // next FLUSH_RECHECK_MS re-check
  assert.equal(inner.sent.length, 1, "the safety-net re-check delivers after a silent preflight death");
});

test("real wrapper: the settled window still counts as busy (no in-window send)", async (t) => {
  resetSubagentNotificationsForTests();
  const inner = makeInner();
  let resolvePrompt;
  inner.prompt = (_message, options) => {
    options.preflightResult(true);
    inner.streaming = true;
    inner.fire({ type: "agent_start" });
    return new Promise((resolve) => {
      resolvePrompt = resolve;
    });
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.start();

  const prompting = wrapper.send({ type: "prompt", message: "work" });
  await tick();

  // Simulate the SDK settled window: streaming has flipped off (isIdle true)
  // but the prompt promise has not resolved, so the real counter is still 1.
  // A flush must bail here and wait for prompt_done — this is the production
  // path the real-SDK matrix cannot reach with its count=0 stub.
  inner.streaming = false;
  const { deps } = makeDeps(wrapper, "parent-C");
  enqueueSubagentCompletion(makeRun("parent-C"), deps);
  await tick(60);
  assert.equal(inner.sent.length, 0, "the settled window is still busy via the prompt counter");

  inner.fire({ type: "agent_settled" });
  resolvePrompt();
  await prompting;
  await tick(60);
  assert.equal(inner.sent.length, 1, "delivery happens only after the run fully settles");
});
