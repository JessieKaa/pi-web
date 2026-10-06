import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  enqueueSubagentCompletion,
  removeClaimedSubagentResult,
  clearSubagentNotificationsForParent,
  markSessionDeleting,
  unmarkSessionDeleting,
  isSessionDeleting,
  getPendingSubagentNotificationCount,
  resetSubagentNotificationsForTests,
} = await createJiti(import.meta.url).import("./subagent-notifications.ts");
const { SUBAGENT_REPORT_PREFIX } = await createJiti(import.meta.url).import("./subagent-runtime.ts");

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const keyOf = (run) => `${run.sessionId}\0${run.completedAt ?? ""}`;

let parentSeq = 0;
function nextParent() {
  parentSeq += 1;
  return `parent-${parentSeq}`;
}

function makeRun(parentSessionId, overrides = {}) {
  return {
    sessionId: `child-${parentSessionId}-1`,
    sessionPath: "/tmp/child.jsonl",
    parentSessionId,
    parentToolCallId: "tool-call",
    profile: "explore",
    description: "Find parser",
    task: "Find the parser",
    runInBackground: true,
    status: "completed",
    createdAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    result: "done",
    ...overrides,
  };
}

/** Fake wrapper implementing the SubagentNotificationWrapper contract. */
function makeWrapper({ idle = true, inFlight = 0, sendError = null } = {}) {
  const listeners = new Set();
  const wrapper = {
    alive: true,
    sent: [],
    sendAttempts: 0,
    promptInFlight: inFlight,
    isAlive: () => wrapper.alive,
    getPromptInFlight: () => wrapper.promptInFlight,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event) {
      // Keep the fake faithful to the SDK: an active agent run implies the
      // session is not idle, and settling returns it to idle. The coordinator's
      // flush-time self-heal relies on this invariant (a real run always holds
      // isIdle false until its settled window, where the wrapper prompt counter
      // or the SDK defer branch still protects delivery).
      if (event.type === "agent_start") wrapper.currentIdle = false;
      else if (event.type === "agent_settled") wrapper.currentIdle = true;
      for (const listener of [...listeners]) listener(event);
    },
    listenerCount: () => listeners.size,
    currentIdle: idle,
    setIdle(value) {
      wrapper.currentIdle = value;
    },
    inner: {
      get isIdle() {
        return wrapper.currentIdle;
      },
      sendCustomMessage: async (message, options) => {
        wrapper.sendAttempts += 1;
        if (sendError) throw sendError;
        wrapper.sent.push({ message, options });
      },
    },
  };
  return wrapper;
}

function makeDeps({ wrapper = undefined, sessionFile = "/tmp/parent.jsonl", reopenWrapper = null, reopenError = null } = {}) {
  const claims = new Set();
  const state = { wrapper, reopenCalls: [], resolveCalls: [] };
  const deps = {
    getSession: () => state.wrapper,
    resolveSessionPath: async (sessionId) => {
      state.resolveCalls.push(sessionId);
      return sessionFile;
    },
    reopenSession: async (sessionId, filePath) => {
      state.reopenCalls.push([sessionId, filePath]);
      if (reopenError) throw reopenError;
      state.wrapper = reopenWrapper;
      return reopenWrapper;
    },
    isResultClaimed: (run) => claims.has(keyOf(run)),
    claimResult: (run) => { claims.add(keyOf(run)); },
    isSessionDeleting,
  };
  return { deps, claims, state };
}

function silenceWarn(fn) {
  const original = console.warn;
  console.warn = () => {};
  return fn().finally(() => { console.warn = original; });
}

test("enqueue flushes same-tick completions as one batched message", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const wrapper = makeWrapper();
  const { deps, claims } = makeDeps({ wrapper });
  const runA = makeRun(parent, { sessionId: "child-a", result: "result A" });
  const runB = makeRun(parent, { sessionId: "child-b", result: "result B" });
  const runC = makeRun(parent, { sessionId: "child-c", result: "result C" });

  enqueueSubagentCompletion(runA, deps);
  enqueueSubagentCompletion(runB, deps);
  enqueueSubagentCompletion(runC, deps);
  assert.equal(getPendingSubagentNotificationCount(parent), 3);

  await tick();

  assert.equal(wrapper.sent.length, 1, "three completions coalesce into a single send");
  const { message, options } = wrapper.sent[0];
  assert.equal(message.customType, "pi-web:subagent-notification");
  assert.equal(message.display, true);
  assert.equal(message.details.batch, true);
  assert.equal(message.details.reports.length, 3);
  assert.deepEqual(
    message.details.reports.map((report) => report.sessionId),
    ["child-a", "child-b", "child-c"],
  );
  assert.ok(message.content.startsWith(SUBAGENT_REPORT_PREFIX));
  assert.ok(message.content.includes("result A") && message.content.includes("result B") && message.content.includes("result C"));
  assert.deepEqual(options, { deliverAs: "followUp", triggerTurn: true });
  assert.equal(getPendingSubagentNotificationCount(parent), 0);
  assert.equal(claims.size, 3, "every member is claimed at invocation");
});

test("duplicate enqueue of the same completion key is idempotent", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const wrapper = makeWrapper();
  const { deps } = makeDeps({ wrapper });
  const run = makeRun(parent);

  enqueueSubagentCompletion(run, deps);
  enqueueSubagentCompletion(run, deps);
  assert.equal(getPendingSubagentNotificationCount(parent), 1);

  await tick();
  assert.equal(wrapper.sent.length, 1);
  assert.equal(wrapper.sent[0].message.details.reports.length, 1);
});

test("a result claimed before flush is filtered out of the batch", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const wrapper = makeWrapper();
  const { deps, claims } = makeDeps({ wrapper });
  const collected = makeRun(parent, { sessionId: "child-collected", result: "already read" });
  const pendingRun = makeRun(parent, { sessionId: "child-pending", result: "fresh" });

  enqueueSubagentCompletion(collected, deps);
  enqueueSubagentCompletion(pendingRun, deps);
  // get_subagent_result collected one of them before the flush fired.
  claims.add(keyOf(collected));
  removeClaimedSubagentResult(collected);

  await tick();
  assert.equal(wrapper.sent.length, 1);
  assert.deepEqual(
    wrapper.sent[0].message.details.reports.map((report) => report.sessionId),
    ["child-pending"],
  );
  assert.ok(!wrapper.sent[0].message.content.includes("already read"));
});

test("claiming the last pending item cancels the scheduled flush", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const wrapper = makeWrapper();
  const { deps } = makeDeps({ wrapper });
  const run = makeRun(parent);

  enqueueSubagentCompletion(run, deps);
  removeClaimedSubagentResult(run);
  assert.equal(getPendingSubagentNotificationCount(parent), 0);

  await tick();
  assert.equal(wrapper.sent.length, 0, "no message is sent once every member was collected");
  assert.equal(wrapper.sendAttempts, 0);
});

test("claim-at-invocation: a rejected send is warned about and never retried", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const wrapper = makeWrapper({ sendError: new Error("send blew up") });
  const { deps, claims } = makeDeps({ wrapper });
  const run = makeRun(parent);

  await silenceWarn(async () => {
    enqueueSubagentCompletion(run, deps);
    await tick();
    assert.equal(wrapper.sendAttempts, 1);
    assert.equal(getPendingSubagentNotificationCount(parent), 0, "the item leaves the queue at invocation");
    assert.ok(claims.has(keyOf(run)), "the permanent claim was written before the rejection");

    // Later readiness events must not resurrect the failed delivery.
    wrapper.emit({ type: "agent_settled" });
    await tick();
    assert.equal(wrapper.sendAttempts, 1, "a settled event does not retry the claimed failure");

    // Only a genuinely new completion produces another attempt.
    const other = makeRun(parent, { sessionId: "child-other", result: "unrelated" });
    enqueueSubagentCompletion(other, deps);
    await tick();
    assert.equal(wrapper.sendAttempts, 2);
    assert.ok(claims.has(keyOf(other)), "the new completion is claimed at its own invocation");
  });
});

test("a busy parent defers delivery until agent_settled", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const wrapper = makeWrapper();
  const { deps } = makeDeps({ wrapper });

  // The completion subscribes the coordinator; a run starting in the same tick
  // (before the scheduled flush fires) must still gate the send.
  enqueueSubagentCompletion(makeRun(parent), deps);
  wrapper.emit({ type: "agent_start" });
  await tick();
  assert.equal(wrapper.sent.length, 0, "no send while an agent run is active");
  assert.equal(getPendingSubagentNotificationCount(parent), 1);

  wrapper.emit({ type: "agent_settled" });
  await tick();
  assert.equal(wrapper.sent.length, 1, "settling the run releases the queued batch");
});

test("an in-flight prompt defers delivery until prompt_done", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const wrapper = makeWrapper({ inFlight: 1 });
  const { deps } = makeDeps({ wrapper });

  enqueueSubagentCompletion(makeRun(parent), deps);
  await tick();
  assert.equal(wrapper.sent.length, 0, "the preflight window counts as busy");

  // A prompt that fails AFTER preflight acceptance resolves the wrapper prompt
  // promise, which emits prompt_done (rpc-manager only emits it post-acceptance).
  wrapper.promptInFlight = 0;
  wrapper.emit({ type: "prompt_done" });
  await tick();
  assert.equal(wrapper.sent.length, 1, "prompt completion releases the queued batch");
});

test("a prompt rejected in preflight emits no event; the re-check timer releases the latch", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const wrapper = makeWrapper({ inFlight: 1 });
  const { deps } = makeDeps({ wrapper });

  enqueueSubagentCompletion(makeRun(parent), deps);
  await tick();
  assert.equal(wrapper.sent.length, 0, "the preflight window counts as busy");

  // Preflight rejection: the counter drops but neither prompt_done nor
  // prompt_error is emitted (rpc-manager emits them only after acceptance).
  // Without the FLUSH_RECHECK_MS safety net this pending item would sit forever.
  wrapper.promptInFlight = 0;
  await tick(40);
  assert.equal(wrapper.sent.length, 0, "no event, no delivery yet");
  await tick(300);
  assert.equal(wrapper.sent.length, 1, "the re-check timer releases the stale latch");
});

test("a stale subscription-time busy latch self-heals at flush time", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  // Subscribed while a run is active (isIdle false): the latch goes on. The run
  // then ends without any agent_settled reaching this coordinator (e.g. it
  // started before subscription and its events were consumed elsewhere).
  const wrapper = makeWrapper({ idle: false });
  const { deps } = makeDeps({ wrapper });

  enqueueSubagentCompletion(makeRun(parent), deps);
  await tick();
  assert.equal(wrapper.sent.length, 0);

  wrapper.setIdle(true);
  // No event at all: a fresh completion re-triggers the flush, which must heal
  // the latch (count is 0 and the session is idle) instead of bailing forever.
  enqueueSubagentCompletion(
    makeRun(parent, { sessionId: `child-${parent}-2`, completedAt: "2026-01-01T00:02:00.000Z" }),
    deps,
  );
  await tick();
  assert.equal(wrapper.sent.length, 1, "stale latch healed at flush time");
  assert.equal(wrapper.sent[0].message.details.reports.length, 2, "both members delivered in one batch");
});

test("a streaming (non-idle) inner session defers delivery", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const wrapper = makeWrapper({ idle: false });
  const { deps } = makeDeps({ wrapper });

  enqueueSubagentCompletion(makeRun(parent), deps);
  await tick();
  assert.equal(wrapper.sent.length, 0);

  wrapper.emit({ type: "agent_settled" });
  await tick();
  assert.equal(wrapper.sent.length, 1);
});

test("a dead parent wrapper is reopened before delivery", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const reopened = makeWrapper();
  const { deps, state } = makeDeps({ wrapper: undefined, reopenWrapper: reopened });

  enqueueSubagentCompletion(makeRun(parent), deps);
  await tick();

  assert.deepEqual(state.reopenCalls, [[parent, "/tmp/parent.jsonl"]]);
  assert.equal(reopened.sent.length, 1, "the batch is delivered through the reopened session");
  assert.equal(reopened.listenerCount(), 1, "the coordinator subscribes to the reopened wrapper");
});

test("a refused reopen keeps the items pending", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const { deps, state } = makeDeps({ wrapper: undefined, reopenError: new Error("cannot reopen") });

  await silenceWarn(async () => {
    enqueueSubagentCompletion(makeRun(parent), deps);
    await tick();
    assert.equal(state.reopenCalls.length, 1);
    assert.equal(getPendingSubagentNotificationCount(parent), 1, "pre-invocation failure keeps the item pending");
  });
});

test("the deletion fence blocks both flush and reopen", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const reopened = makeWrapper();
  const { deps, state } = makeDeps({ wrapper: undefined, reopenWrapper: reopened });
  const run = makeRun(parent);

  markSessionDeleting(parent);
  try {
    enqueueSubagentCompletion(run, deps);
    await tick();
    assert.equal(state.reopenCalls.length, 0, "a session being deleted is never reopened");
    assert.equal(state.resolveCalls.length, 0, "the fence fires before any session-path work");
    assert.equal(reopened.sent.length, 0);
    assert.equal(getPendingSubagentNotificationCount(parent), 1, "the item stays queued for the delete to clear");
  } finally {
    unmarkSessionDeleting(parent);
  }
  assert.equal(isSessionDeleting(parent), false);

  // After the fence lifts, a natural event delivers through the reopen path.
  enqueueSubagentCompletion(makeRun(parent, { sessionId: "child-2", result: "later" }), deps);
  await tick();
  assert.equal(state.reopenCalls.length, 1);
  assert.equal(reopened.sent.length, 1, "both completions arrive in one batch");
  assert.equal(reopened.sent[0].message.details.reports.length, 2);
});

test("a live wrapper under deletion is not sent to either", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const wrapper = makeWrapper();
  const { deps } = makeDeps({ wrapper });

  markSessionDeleting(parent);
  try {
    enqueueSubagentCompletion(makeRun(parent), deps);
    await tick();
    assert.equal(wrapper.sent.length, 0);
    assert.equal(getPendingSubagentNotificationCount(parent), 1);
  } finally {
    unmarkSessionDeleting(parent);
  }
});

test("clear drops the queue, cancels the flush and unsubscribes", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const wrapper = makeWrapper();
  const { deps } = makeDeps({ wrapper });

  enqueueSubagentCompletion(makeRun(parent), deps);
  assert.equal(wrapper.listenerCount(), 1, "the first pending item subscribes the coordinator");

  clearSubagentNotificationsForParent(parent);
  assert.equal(getPendingSubagentNotificationCount(parent), 0);
  assert.equal(wrapper.listenerCount(), 0, "shutdown unsubscribes the event listener");

  wrapper.emit({ type: "agent_settled" });
  await tick();
  assert.equal(wrapper.sent.length, 0, "nothing flushes after the parent is gone");
});

test("readiness is evaluated at flush time, not at enqueue time", async () => {
  resetSubagentNotificationsForTests();
  const parent = nextParent();
  const wrapper = makeWrapper({ idle: false });
  const { deps } = makeDeps({ wrapper });

  enqueueSubagentCompletion(makeRun(parent, { sessionId: "child-x", result: "X" }), deps);
  // The parent goes idle before the scheduled flush fires: no extra event needed,
  // the enqueue-armed flush itself re-checks readiness.
  // Subscribe-time busy flag was raised because the wrapper was not idle; clear it
  // the way the SDK would: the run settles.
  wrapper.emit({ type: "agent_settled" });
  await tick();
  assert.equal(wrapper.sent.length, 1);
});
