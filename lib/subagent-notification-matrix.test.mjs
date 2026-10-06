/**
 * Target-behavior test matrix for the subagent completion notification fix
 * (plan v4 §5, items 1-9).
 *
 * These tests drive the coordinator's public surface only:
 *
 *   enqueueSubagentCompletion(run, deps)
 *   removeClaimedSubagentResult(run)
 *   clearSubagentNotificationsForParent(parentSessionId)
 *   markSessionDeleting(sessionId) / unmarkSessionDeleting(sessionId)
 *   getPendingSubagentNotificationCount(parentSessionId)
 *   resetSubagentNotificationsForTests()
 *
 * with deps = { getSession, resolveSessionPath, reopenSession, isResultClaimed,
 * claimResult, isSessionDeleting }. The parent is a REAL AgentSession backed by
 * the pi-ai faux provider (no auth, no network, isolated PI_CODING_AGENT_DIR);
 * assertions read the raw SessionManager entries (custom_message count and
 * details shape) and the faux provider request counter — never UI cards and
 * never sendCustomMessage promise resolution (the SDK resolves deferred sends
 * before actual delivery, agent-session.js:1503-1505).
 *
 * On unfixed main lib/subagent-notifications.ts does not exist, so every test
 * here fails at requireCoordinator() — that is the expected red state.
 *
 * Run:  node --test lib/subagent-notification-matrix.test.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";

// Isolation first: the SDK resolves its agent dir lazily from this env var, and
// PI_OFFLINE keeps ModelRuntime from attempting any catalog network refresh.
process.env.PI_CODING_AGENT_DIR ??= mkdtempSync(join(tmpdir(), "pi-web-matrix-agent-"));
process.env.PI_OFFLINE = "1";

const { createJiti } = await import("jiti");
const {
  createAgentSessionServices,
  createAgentSessionFromServices,
  SessionManager,
  SettingsManager,
} = await import("@earendil-works/pi-coding-agent");
const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
let coordinator;
let coordinatorLoadError;
try {
  coordinator = await jiti.import("./subagent-notifications.ts");
} catch (error) {
  coordinatorLoadError = error;
}

function requireCoordinator() {
  assert.ok(
    coordinator,
    `lib/subagent-notifications.ts is not available yet (expected red on main): ${
      coordinatorLoadError?.code ?? coordinatorLoadError?.message ?? "unknown import failure"
    }`,
  );
  return coordinator;
}

const NOTIFICATION_TYPE = "pi-web:subagent-notification";

/** Claim key kept in sync with subagent-runtime.ts subagentResultKey (plan v4 §3.1). */
function claimKeyOf(run) {
  return `${run.sessionId}\0${run.completedAt ?? ""}`;
}

/** A completed background subagent run, shaped like subagent-runtime produces. */
function makeCompletedRun(index, parentSessionId) {
  return {
    sessionId: `child-${index}-${randomUUID()}`,
    sessionPath: "",
    parentSessionId,
    parentToolCallId: `tool-${index}`,
    profile: "general-purpose",
    description: `fake background child ${index}`,
    task: `task ${index}`,
    runInBackground: true,
    status: "completed",
    createdAt: new Date(1_760_000_000_000).toISOString(),
    completedAt: new Date(1_760_000_000_000 + (index + 1) * 1000).toISOString(),
    result: `report ${index}`,
  };
}

function notificationEntries(session) {
  return session.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "custom_message" && entry.customType === NOTIFICATION_TYPE);
}

async function drainMacrotasks(ticks = 20) {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Condition barrier: polls on macrotasks until the condition holds. The timeout
 *  is a failure guard, not a timing device — tests never sleep to "hope". */
async function waitFor(condition, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Real AgentSession + faux provider harness.
 *
 * - The faux response router self-replenishes one generic "ack" response and
 *   counts every provider request in faux.state.callCount.
 * - latchNextResponse() arms a one-shot gate: the NEXT model response blocks
 *   until release() is called. This is how tests hold the parent in the
 *   streaming state (or hold a notification run in flight) deterministically.
 * - deps.claimResult/isResultClaimed are backed by a test-owned claim set using
 *   the production claim key; markSessionDeleting is additionally mirrored into
 *   the module-level deletion fence via the coordinator's public API.
 */
async function createHarness(t, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-matrix-cwd-"));
  const faux = fauxProvider();
  const controls = { latchNext: null };
  const router = async () => {
    faux.appendResponses([router]);
    const latch = controls.latchNext;
    if (latch) {
      controls.latchNext = null;
      latch.notifyStarted();
      await latch.gate;
    }
    return fauxAssistantMessage("ack");
  };
  faux.setResponses([router]);

  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-matrix-session-agent-"));
  const settingsManager = SettingsManager.create(cwd, agentDir);
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager,
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      ...(options.extensions ? { extensionFactories: options.extensions } : {}),
    },
  });
  services.modelRuntime.registerNativeProvider(faux.provider);
  await services.modelRuntime.refresh({ allowNetwork: false });
  const model = services.modelRuntime.getModel("faux", "faux-1");
  assert.ok(model, "faux model must be registered on the runtime");

  const claims = new Set();
  const deleting = new Set();
  const sessions = new Map();
  const sessionPaths = new Map();
  let reopenImpl = async (id) => {
    throw new Error(`unexpected reopenSession call for ${id}`);
  };
  let reopenCalls = 0;

  function makeWrapper(session) {
    let alive = true;
    return {
      inner: session,
      sessionFile: session.sessionFile,
      cwd,
      isAlive: () => alive,
      isRunning: () => session.isStreaming,
      // Contract method (plan v4 §3.2): this harness issues prompts through
      // session.prompt directly, so the RPC prompt in-flight count is 0.
      getPromptInFlight: () => 0,
      waitUntilReady: async () => {},
      onEvent: (listener) => session.subscribe(listener),
      dispose() {
        alive = false;
        session.dispose();
      },
    };
  }

  /** Creates a parent session and runs one ordinary prompt so the session file
   *  exists on disk (SessionManager.create defers the first flush). Baseline
   *  provider request count after this is exactly 1. */
  async function createParent() {
    const sessionManager = SessionManager.create(cwd);
    const { session } = await createAgentSessionFromServices({ services, sessionManager, model });
    const wrapper = makeWrapper(session);
    sessions.set(session.sessionId, wrapper);
    sessionPaths.set(session.sessionId, session.sessionFile);
    t.after(() => {
      try {
        wrapper.dispose();
      } catch {
        // already disposed
      }
      sessions.delete(session.sessionId);
    });
    return { session, wrapper };
  }

  const deps = {
    getSession: (id) => sessions.get(id),
    resolveSessionPath: async (id) => sessionPaths.get(id) ?? null,
    reopenSession: (id, file) => {
      reopenCalls += 1;
      return reopenImpl(id, file);
    },
    isResultClaimed: (run) => claims.has(claimKeyOf(run)),
    claimResult: (run) => {
      const key = claimKeyOf(run);
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    },
    isSessionDeleting: (id) => deleting.has(id),
  };

  function latchNextResponse() {
    let notifyStarted;
    let release;
    const started = new Promise((resolve) => {
      notifyStarted = resolve;
    });
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    controls.latchNext = { notifyStarted, gate };
    return { started, release };
  }

  /** Simulates get_subagent_result collecting a finished run: permanent claim
   *  plus synchronous removal from the pending notification queue. */
  function claim(N, run) {
    deps.claimResult(run);
    N.removeClaimedSubagentResult(run);
  }

  function markDeleting(N, id) {
    deleting.add(id);
    N.markSessionDeleting(id);
  }

  function unmarkDeleting(N, id) {
    deleting.delete(id);
    N.unmarkSessionDeleting(id);
  }

  /** Reopens a disposed parent from its session file, like rpc-manager does. */
  async function reopenFromFile(id, file) {
    const manager = SessionManager.open(file);
    const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model });
    const wrapper = makeWrapper(session);
    sessions.set(id, wrapper);
    t.after(() => {
      try {
        wrapper.dispose();
      } catch {
        // already disposed
      }
      sessions.delete(id);
    });
    return wrapper;
  }

  return {
    faux,
    services,
    model,
    deps,
    sessions,
    createParent,
    latchNextResponse,
    claim,
    markDeleting,
    unmarkDeleting,
    reopenFromFile,
    setReopenImpl(impl) {
      reopenImpl = impl;
    },
    getReopenCalls: () => reopenCalls,
  };
}

/** Settles every pending activity: waits for real idleness, then drains the
 *  macrotask queue so a setTimeout(0)-scheduled flush has provably run. */
async function settleAndDrain(session, ticks = 20) {
  await session.waitForIdle();
  await drainMacrotasks(ticks);
}

test.beforeEach(() => {
  coordinator?.resetSubagentNotificationsForTests?.();
});

// ---------------------------------------------------------------------------
// §5.1 — 5 completions, all claimed before the parent settles
// ---------------------------------------------------------------------------
test("matrix 1: 5 claimed completions produce 0 notification entries and 0 extra requests", async (t) => {
  const N = requireCoordinator();
  const harness = await createHarness(t);
  const { session } = await harness.createParent();

  const latch = harness.latchNextResponse();
  const prompting = session.prompt("parent is busy working");
  await latch.started;
  assert.equal(session.isStreaming, true, "parent must be streaming while completions arrive");
  const baseline = harness.faux.state.callCount;
  assert.equal(baseline, 1, "only the parent's own request so far");

  const runs = Array.from({ length: 5 }, (_, i) => makeCompletedRun(i, session.sessionId));
  for (const run of runs) N.enqueueSubagentCompletion(run, harness.deps);
  assert.equal(N.getPendingSubagentNotificationCount(session.sessionId), 5, "all 5 completions are pending");

  // All five results are collected before the parent's turn settles.
  for (const run of runs) harness.claim(N, run);
  assert.equal(
    N.getPendingSubagentNotificationCount(session.sessionId),
    0,
    "claiming must remove completions from the pending queue",
  );

  latch.release();
  await prompting;
  await settleAndDrain(session);

  assert.equal(notificationEntries(session).length, 0, "claimed results produce no notification entries");
  assert.equal(
    harness.faux.state.callCount - baseline,
    0,
    "claimed results produce no extra provider requests",
  );
});

// ---------------------------------------------------------------------------
// §5.2 — 5 unclaimed completions: exactly one batched message, one extra run
// ---------------------------------------------------------------------------
test("matrix 2: 5 unclaimed completions become 1 batched custom_message and 1 extra run", async (t) => {
  const N = requireCoordinator();
  const harness = await createHarness(t);
  const { session } = await harness.createParent();

  const latch = harness.latchNextResponse();
  const prompting = session.prompt("parent is busy working");
  await latch.started;
  const baseline = harness.faux.state.callCount;

  const runs = Array.from({ length: 5 }, (_, i) => makeCompletedRun(i, session.sessionId));
  for (const run of runs) N.enqueueSubagentCompletion(run, harness.deps);

  latch.release();
  await prompting;
  await waitFor(() => notificationEntries(session).length >= 1, "batched notification delivery");
  await settleAndDrain(session);

  const entries = notificationEntries(session);
  assert.equal(entries.length, 1, "all unclaimed completions must collapse into exactly one notification");
  const entry = entries[0];
  assert.equal(entry.details?.batch, true, "notification must carry details.batch === true");
  assert.equal(entry.details?.reports?.length, 5, "batch must contain all 5 reports");
  assert.deepEqual(
    [...entry.details.reports.map((report) => report.sessionId)].sort(),
    runs.map((run) => run.sessionId).sort(),
    "batch members must be exactly the 5 completed runs",
  );
  assert.ok(
    JSON.stringify(entry.content).includes("[subagent-notification]"),
    "notification content keeps the subagent report prefix",
  );
  assert.equal(
    harness.faux.state.callCount - baseline,
    1,
    "the batched notification must trigger exactly one extra provider request",
  );
  assert.equal(N.getPendingSubagentNotificationCount(session.sessionId), 0, "queue is drained after delivery");
});

// ---------------------------------------------------------------------------
// §5.3 — mixed: 3 claimed, 2 unclaimed
// ---------------------------------------------------------------------------
test("matrix 3: mixed claims deliver 1 batch containing exactly the 2 unclaimed members", async (t) => {
  const N = requireCoordinator();
  const harness = await createHarness(t);
  const { session } = await harness.createParent();

  const latch = harness.latchNextResponse();
  const prompting = session.prompt("parent is busy working");
  await latch.started;
  const baseline = harness.faux.state.callCount;

  const runs = Array.from({ length: 5 }, (_, i) => makeCompletedRun(i, session.sessionId));
  for (const run of runs) N.enqueueSubagentCompletion(run, harness.deps);

  const claimed = runs.slice(0, 3);
  const unclaimed = runs.slice(3);
  for (const run of claimed) harness.claim(N, run);

  latch.release();
  await prompting;
  await waitFor(() => notificationEntries(session).length >= 1, "batched notification delivery");
  await settleAndDrain(session);

  const entries = notificationEntries(session);
  assert.equal(entries.length, 1, "the unclaimed remainder must collapse into exactly one notification");
  assert.equal(entries[0].details?.batch, true);
  assert.deepEqual(
    [...entries[0].details.reports.map((report) => report.sessionId)].sort(),
    unclaimed.map((run) => run.sessionId).sort(),
    "the batch must contain exactly the 2 unclaimed runs",
  );
  assert.equal(harness.faux.state.callCount - baseline, 1, "exactly one extra provider request");
});

// ---------------------------------------------------------------------------
// §5.4 — claim lands after the flush is scheduled but before it fires
// ---------------------------------------------------------------------------
test("matrix 4: claiming inside the scheduled-flush window excludes the item and cancels the flush", async (t) => {
  const N = requireCoordinator();
  const harness = await createHarness(t);
  const { session } = await harness.createParent();
  const baseline = harness.faux.state.callCount;

  // Parent is idle: enqueue schedules a flush on a macrotask. Claiming
  // synchronously — before any timer can fire — must win the race.
  const run = makeCompletedRun(0, session.sessionId);
  N.enqueueSubagentCompletion(run, harness.deps);
  harness.claim(N, run);

  assert.equal(N.getPendingSubagentNotificationCount(session.sessionId), 0, "pending queue is empty after the claim");

  await settleAndDrain(session, 30);

  assert.equal(notificationEntries(session).length, 0, "an emptied queue must cancel the scheduled flush");
  assert.equal(harness.faux.state.callCount - baseline, 0, "no provider request may fire");
});

// ---------------------------------------------------------------------------
// §5.5 — flush fires inside the settled window: SDK defer delivers exactly once
// ---------------------------------------------------------------------------
test("matrix 5: a flush landing inside the settled window is deferred and delivered exactly once", async (t) => {
  const N = requireCoordinator();
  const order = [];
  const holder = {};
  const testState = { armed: true, observedDuringWindow: undefined };

  // An extension that blocks inside agent_settled. While it holds the settled
  // window open, it enqueues a completion; the coordinator's macrotask flush
  // can then fire while the SDK is still emitting agent_settled
  // (agent-session.js:533-541), which must route through the SDK defer branch
  // (agent-session.js:1503-1505) and deliver exactly once, after handlers
  // complete.
  const blocker = {
    name: "matrix-settled-blocker",
    hidden: true,
    factory: (pi) => {
      pi.on("agent_settled", async () => {
        if (!testState.armed) return;
        testState.armed = false;
        order.push("handler-enter");
        N.enqueueSubagentCompletion(testState.run, testState.deps);
        // Hold the window open across several macrotask ticks so the flush
        // timer provably fires inside the window.
        for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
        testState.observedDuringWindow = {
          notifications: notificationEntries(holder.session).length,
          calls: harness.faux.state.callCount,
        };
        order.push("handler-exit");
      });
    },
  };

  const harness = await createHarness(t, { extensions: [blocker] });
  const { session } = await harness.createParent();
  holder.session = session;
  session.subscribe((event) => {
    if (event.type === "message_start" && event.message?.role === "custom") {
      order.push("notification-message-start");
    }
  });

  testState.run = makeCompletedRun(0, session.sessionId);
  testState.deps = harness.deps;
  const baseline = harness.faux.state.callCount;

  await session.prompt("trigger a run that settles");
  await waitFor(() => notificationEntries(session).length >= 1, "deferred notification delivery");
  await settleAndDrain(session);

  assert.equal(order[0], "handler-enter", "the blocking handler must run inside the settled window");
  assert.deepEqual(
    testState.observedDuringWindow,
    { notifications: 0, calls: baseline + 1 },
    "nothing may be delivered while the settled window is still blocked",
  );
  const entries = notificationEntries(session);
  assert.equal(entries.length, 1, "exactly one notification must be delivered after handlers complete");
  assert.equal(entries[0].details?.batch, true);
  assert.equal(entries[0].details?.reports?.length, 1);
  assert.equal(
    harness.faux.state.callCount - baseline,
    2,
    "exactly one extra provider request on top of the parent's own run",
  );
  assert.ok(
    order.indexOf("notification-message-start") > order.indexOf("handler-exit"),
    `delivery must happen after the settled-window handler completes; observed order: ${order.join(" -> ")}`,
  );
});

// ---------------------------------------------------------------------------
// §5.6 — Stop during the notification run: no re-delivery afterwards
// ---------------------------------------------------------------------------
test("matrix 6: stopping the notification run does not re-deliver on the next ordinary prompt", async (t) => {
  const N = requireCoordinator();
  const harness = await createHarness(t);
  const { session } = await harness.createParent();
  const baseline = harness.faux.state.callCount;

  // The notification run's model response is gated so Stop lands mid-run.
  const latch = harness.latchNextResponse();
  N.enqueueSubagentCompletion(makeCompletedRun(0, session.sessionId), harness.deps);

  await latch.started;
  assert.equal(session.isStreaming, true, "the notification run must be in flight");
  assert.equal(notificationEntries(session).length, 1, "the batched message is already in the session");
  // Claim-at-invocation (plan v4 §3.3): the member was claimed when the send
  // was invoked, so the abort cannot produce a re-delivery.
  assert.equal(N.getPendingSubagentNotificationCount(session.sessionId), 0);

  // abort() awaits waitForIdle, which needs the gated response to finish;
  // request the abort first, then release the gate (the faux stream observes
  // the aborted signal and terminates the run).
  const aborting = session.abort();
  latch.release();
  await aborting;
  await settleAndDrain(session);

  assert.equal(notificationEntries(session).length, 1, "abort must not duplicate the notification entry");
  const afterAbort = harness.faux.state.callCount;

  await session.prompt("a completely ordinary follow-up question");
  await settleAndDrain(session);

  assert.equal(notificationEntries(session).length, 1, "the ordinary prompt must not re-deliver the notification");
  assert.equal(
    harness.faux.state.callCount - afterAbort,
    1,
    "the ordinary prompt costs exactly one request — no notification re-run",
  );
  assert.equal(
    harness.faux.state.callCount - baseline,
    2,
    "total: one notification run (aborted) + one ordinary run",
  );
});

// ---------------------------------------------------------------------------
// §5.7 — parent deleted while completions are pending
// ---------------------------------------------------------------------------
test("matrix 7: deleting the parent while pending skips reopen and delivery (double-mark safe)", async (t) => {
  const N = requireCoordinator();
  const harness = await createHarness(t);
  const { session, wrapper } = await harness.createParent();
  const parentId = session.sessionId;
  const sessionFile = session.sessionFile;

  // Give the parent real history so the session file exists on disk, then
  // dispose it: the wrapper is gone (idle disposal / deletion teardown).
  await session.prompt("parent history");
  await settleAndDrain(session);
  const baseline = harness.faux.state.callCount;
  wrapper.dispose();
  harness.sessions.delete(parentId);

  N.enqueueSubagentCompletion(makeCompletedRun(0, parentId), harness.deps);
  // DELETE route semantics (plan v4 §3.5): the id enters the deletion set at
  // handler entry; a concurrent second DELETE marks it again — a Set makes
  // that idempotent.
  harness.markDeleting(N, parentId);
  harness.markDeleting(N, parentId);

  await drainMacrotasks(30);

  assert.equal(harness.getReopenCalls(), 0, "a deleting parent must never be reopened");
  const onDisk = SessionManager.open(sessionFile)
    .getEntries()
    .filter((entry) => entry.type === "custom_message" && entry.customType === NOTIFICATION_TYPE);
  assert.equal(onDisk.length, 0, "no notification may be written for a deleting parent");
  assert.equal(harness.faux.state.callCount - baseline, 0, "no provider request may fire");

  harness.unmarkDeleting(N, parentId);
});

// ---------------------------------------------------------------------------
// §5.8 — idle-disposed parent with unclaimed completions: reopen once, one batch
// ---------------------------------------------------------------------------
test("matrix 8: an idle-disposed parent is reopened exactly once and receives one batch", async (t) => {
  const N = requireCoordinator();
  const harness = await createHarness(t);
  const { session, wrapper } = await harness.createParent();
  const parentId = session.sessionId;

  await session.prompt("parent history");
  await settleAndDrain(session);
  const baseline = harness.faux.state.callCount;

  // Idle disposal: the wrapper dies, the session file stays.
  wrapper.dispose();
  harness.sessions.delete(parentId);

  harness.setReopenImpl(async (id, file) => harness.reopenFromFile(id, file));

  const runs = Array.from({ length: 2 }, (_, i) => makeCompletedRun(i, parentId));
  for (const run of runs) N.enqueueSubagentCompletion(run, harness.deps);

  await waitFor(
    () => harness.getReopenCalls() > 0 && harness.sessions.has(parentId),
    "parent reopen",
  );
  const reopened = harness.sessions.get(parentId);
  await waitFor(
    () => notificationEntries(reopened.inner).length >= 1,
    "batched notification delivery after reopen",
  );
  await settleAndDrain(reopened.inner);

  assert.equal(harness.getReopenCalls(), 1, "the parent must be reopened exactly once");
  assert.equal(reopened.inner.sessionId, parentId, "the reopened session keeps the same session id");
  const entries = notificationEntries(reopened.inner);
  assert.equal(entries.length, 1, "both completions collapse into one notification after reopen");
  assert.equal(entries[0].details?.batch, true);
  assert.deepEqual(
    [...entries[0].details.reports.map((report) => report.sessionId)].sort(),
    runs.map((run) => run.sessionId).sort(),
  );
  assert.equal(
    harness.faux.state.callCount - baseline,
    1,
    "exactly one extra provider request for the post-reopen batch",
  );
});

// ---------------------------------------------------------------------------
// §5.9 — duplicate completion callback with the same key: idempotent
// ---------------------------------------------------------------------------
test("matrix 9: duplicate completion callbacks for the same key deliver exactly one notification", async (t) => {
  const N = requireCoordinator();
  const harness = await createHarness(t);
  const { session } = await harness.createParent();
  const baseline = harness.faux.state.callCount;

  const run = makeCompletedRun(0, session.sessionId);
  N.enqueueSubagentCompletion(run, harness.deps);
  N.enqueueSubagentCompletion(run, harness.deps);
  assert.equal(
    N.getPendingSubagentNotificationCount(session.sessionId),
    1,
    "the pending queue must dedupe by sessionId\\0completedAt key",
  );

  await waitFor(() => notificationEntries(session).length >= 1, "notification delivery");
  await settleAndDrain(session);

  const entries = notificationEntries(session);
  assert.equal(entries.length, 1, "duplicate completions must produce exactly one notification");
  assert.equal(entries[0].details?.batch, true);
  assert.equal(entries[0].details?.reports?.length, 1, "the batch must contain the deduplicated member once");
  assert.equal(entries[0].details.reports[0]?.sessionId, run.sessionId);
  assert.equal(harness.faux.state.callCount - baseline, 1, "exactly one extra provider request");
});
