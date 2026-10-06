/**
 * Red regression fixture for the background-subagent completion notification bug
 * (plan v4 §1, test §5.0).
 *
 * Bug mechanics (verified against SDK 0.87 source):
 *   - The background completion callback (lib/subagent-extension.ts:196) calls
 *     runtime.notifyParent(run), which issues
 *     sendCustomMessage(..., { deliverAs: "followUp", triggerTurn: true })
 *     (lib/subagent-runtime.ts:714).
 *   - While the parent is streaming, the SDK enqueues each report via
 *     agent.followUp() and resolves the send promise immediately
 *     (agent-session.js:1494-1496). A later claimResult from
 *     get_subagent_result cannot retract an already-enqueued message.
 *   - The agent loop drains follow-ups one at a time (followUpMode defaults to
 *     "one-at-a-time", settings-manager.js:492), so N queued reports become
 *     N notification entries + N extra model requests after the parent's turn
 *     settles — even when every result was already claimed by the user.
 *
 * This file drives a REAL AgentSession backed by the pi-ai faux provider (no
 * real auth, no network, PI_CODING_AGENT_DIR pointed at an isolated mktemp
 * directory) and asserts the FIXED behavior:
 *
 *   5 completions, all claimed before the parent settles
 *     => 0 notification entries in the session, 0 extra provider requests.
 *
 * On unfixed main the observed values are 5 / 5, so both assertions FAIL and
 * print the observed counts. Delivery entry point is adaptive: when the
 * coordinator module (lib/subagent-notifications.ts, post-fix) exists it is
 * used — exactly like the fixed extension callback — otherwise the current
 * notifyParent path is used. Either way the test pins end-user behavior.
 *
 * Run:  node --test lib/subagent-notification-repro.test.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";

// Isolation first: the SDK resolves its agent dir lazily from this env var, and
// PI_OFFLINE keeps ModelRuntime from attempting any catalog network refresh.
process.env.PI_CODING_AGENT_DIR ??= mkdtempSync(join(tmpdir(), "pi-web-repro-agent-"));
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
const { createSubagentController } = await jiti.import("./subagent-runtime.ts");

// Post-fix only: the coordinator the extension callback enqueues into. Absent
// on main — the fallback then delivers through runtime.notifyParent, which is
// exactly what the unfixed extension callback does.
let coordinator;
try {
  coordinator = await jiti.import("./subagent-notifications.ts");
} catch {
  coordinator = undefined;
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

/**
 * Real AgentSession + faux provider. The faux response router keeps exactly one
 * self-replenishing generic response queued; tests can arm a one-shot latch so
 * the next model response blocks on a test-controlled gate (that is what holds
 * the parent in the streaming state while subagent completions arrive).
 * Provider request counting happens at faux.state.callCount — the stream
 * entry point — never at UI or promise level.
 */
async function createHarness(t) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-repro-cwd-"));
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

  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-repro-session-agent-"));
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
    },
  });
  services.modelRuntime.registerNativeProvider(faux.provider);
  await services.modelRuntime.refresh({ allowNetwork: false });
  const model = services.modelRuntime.getModel("faux", "faux-1");
  assert.ok(model, "faux model must be registered on the runtime");

  const sessionManager = SessionManager.create(cwd);
  const { session } = await createAgentSessionFromServices({ services, sessionManager, model });
  t.after(() => {
    try {
      session.dispose();
    } catch {
      // already disposed
    }
  });

  let alive = true;
  const wrapper = {
    inner: session,
    sessionFile: session.sessionFile,
    cwd,
    isAlive: () => alive,
    isRunning: () => session.isStreaming,
    // Contract method (plan v4 §3.2): no RPC prompt command is ever in flight
    // in this harness — prompts go through session.prompt directly.
    getPromptInFlight: () => 0,
    waitUntilReady: async () => {},
    onEvent: (listener) => session.subscribe(listener),
  };
  t.after(() => {
    alive = false;
  });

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

  // Real controller: notifyParent/claimResult are the exact entry points the
  // subagent extension's completion callback and get_subagent_result use.
  const controller = createSubagentController({
    getSession: (id) => (id === session.sessionId && alive ? wrapper : undefined),
    registerSession: () => {},
    reopenSession: async () => {
      throw new Error("reopen must not be called while the parent session is alive");
    },
    resolveSessionPath: async (id) => (id === session.sessionId ? session.sessionFile : null),
    invalidateSessionList: () => {},
  });

  // Coordinator deps (used only when the post-fix module exists). Claim state
  // is the controller's real permanent claim set, mirrored through the deps.
  const deps = {
    getSession: (id) => (id === session.sessionId && alive ? wrapper : undefined),
    resolveSessionPath: async (id) => (id === session.sessionId ? session.sessionFile : null),
    reopenSession: async () => {
      throw new Error("reopen must not be called while the parent session is alive");
    },
    isResultClaimed: (run) => globalThis.__piSubagentResultClaims?.has(claimKeyOf(run)) ?? false,
    claimResult: (run) => controller.extensionRuntime.claimResult(run),
    isSessionDeleting: () => false,
  };

  /** Mirrors the background completion callback in subagent-extension.ts. */
  async function deliverCompletion(run) {
    if (coordinator) {
      coordinator.enqueueSubagentCompletion(run, deps);
      return;
    }
    await controller.extensionRuntime.notifyParent(run);
  }

  /** Mirrors get_subagent_result collecting a finished run. */
  function claim(run) {
    controller.extensionRuntime.claimResult(run);
    coordinator?.removeClaimedSubagentResult(run);
  }

  return { faux, session, latchNextResponse, deliverCompletion, claim };
}

test.beforeEach(() => {
  // Process-wide claim/inflight sets live on globalThis; reset between tests.
  globalThis.__piSubagentResultClaims = new Set();
  globalThis.__piSubagentNotifyInflight = new Set();
  coordinator?.resetSubagentNotificationsForTests?.();
});

test("5 completions claimed before the parent settles: zero notifications, zero extra model requests", async (t) => {
  const harness = await createHarness(t);
  const { session, faux } = harness;

  // Parent starts a run whose first model response is gated: the parent stays
  // in the streaming state until the test releases the latch.
  const latch = harness.latchNextResponse();
  const prompting = session.prompt("parent is busy working");
  await latch.started;
  assert.equal(session.isStreaming, true, "parent must be streaming while completions arrive");

  // Five background subagents complete while the parent streams.
  const runs = Array.from({ length: 5 }, (_, i) => makeCompletedRun(i, session.sessionId));
  for (const run of runs) await harness.deliverCompletion(run);

  // The user (via get_subagent_result) collects all five results before the
  // parent's turn settles.
  for (const run of runs) harness.claim(run);

  latch.release();
  await prompting;
  await session.waitForIdle();
  await drainMacrotasks();

  const observed = {
    notifications: notificationEntries(session).length,
    // One request is the parent's own initial run; anything beyond that is
    // notification-driven follow-up drain.
    extraRequests: faux.state.callCount - 1,
  };
  console.log(
    `[repro] OBSERVED on this build: notificationEntries=${observed.notifications}, ` +
      `extraProviderRequests=${observed.extraRequests} (fixed target: 0 / 0; unfixed main produces 5 / 5)`,
  );

  assert.equal(
    observed.notifications,
    0,
    `claimed subagent results must not produce notification entries; observed ${observed.notifications}`,
  );
  assert.equal(
    observed.extraRequests,
    0,
    `claimed subagent results must not trigger extra model requests; observed ${observed.extraRequests}`,
  );
});

test("5 unclaimed completions while the parent streams collapse into one batch and one extra run", async (t) => {
  const harness = await createHarness(t);
  const { session, faux } = harness;

  const latch = harness.latchNextResponse();
  const prompting = session.prompt("parent is busy working");
  await latch.started;
  assert.equal(session.isStreaming, true);

  const runs = Array.from({ length: 5 }, (_, i) => makeCompletedRun(i, session.sessionId));
  for (const run of runs) await harness.deliverCompletion(run);
  // Nobody claims these results.

  latch.release();
  await prompting;
  await session.waitForIdle();
  await drainMacrotasks();

  const entries = notificationEntries(session);
  const observed = {
    notifications: entries.length,
    extraRequests: faux.state.callCount - 1,
  };
  console.log(
    `[repro] OBSERVED on this build: notificationEntries=${observed.notifications}, ` +
      `extraProviderRequests=${observed.extraRequests} (fixed target: 1 batched / 1; unfixed main produces 5 / 5)`,
  );

  assert.equal(
    observed.notifications,
    1,
    `unclaimed completions must be delivered as exactly one batched notification; observed ${observed.notifications}`,
  );
  assert.equal(
    observed.extraRequests,
    1,
    `the batched notification must cost exactly one extra model request; observed ${observed.extraRequests}`,
  );
  const details = entries[0]?.details;
  assert.equal(details?.batch, true, "the single notification must be the batched shape");
  assert.equal(details?.reports?.length, 5, "the batch must carry all 5 reports");
});
