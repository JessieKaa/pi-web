import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { buildSubagentTree, findOwnedSubagent, collectLiveSubagentSessionIds, collectLiveSubagentRuns } = await jiti.import("./subagent-tree.ts");

function session(id, name, parentSessionId, overrides = {}) {
  return {
    path: `/tmp/${id}.jsonl`,
    id,
    cwd: "/tmp",
    name,
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-01-01T00:00:00.000Z",
    messageCount: 1,
    firstMessage: `first ${id}`,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...overrides,
  };
}

function live(runId, index, overrides = {}) {
  return {
    version: 1,
    entries: [{
      runId,
      ...(index !== undefined ? { index } : {}),
      agent: "worker",
      state: "running",
      startedAt: 1000,
      updatedAt: 1100,
      ...overrides,
    }],
    total: 1,
    omitted: 0,
  };
}

function controls(node) {
  return { steer: node.canSteer, interrupt: node.canInterrupt };
}

test("nests direct children and grandchildren under their durable parents", () => {
  const root = session("root", "Main task");
  const child = session("child", "subagent-worker-317e1ca0-1", "root", { created: "2026-01-01T00:01:00.000Z" });
  const grand = session("grand", "subagent-reviewer-76fa6d64-6031-4824-8a88-1282c22d9afa-2", "child", { created: "2026-01-02T00:00:00.000Z" });
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, child, grand], runs: null, rpcAvailable: false, polledAt: 2000 });

  assert.equal(tree.rootSessionId, "root");
  assert.equal(tree.rpcAvailable, false);
  assert.equal(tree.nodes.length, 1);
  assert.equal(tree.nodes[0].sessionId, "child");
  assert.equal(tree.nodes[0].parentSessionId, "root");
  assert.equal(tree.nodes[0].children.length, 1);
  assert.equal(tree.nodes[0].children[0].sessionId, "grand");
  assert.equal(tree.nodes[0].children[0].parentSessionId, "child");
});

test("durable-only nodes are inactive with no controls or timing", () => {
  const root = session("root", "Main task");
  const child = session("child", "subagent-worker-317e1ca0-1", "root");
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, child], runs: null, rpcAvailable: false, polledAt: 2000 });

  const node = tree.nodes[0];
  assert.equal(node.state, "inactive");
  assert.equal(node.startedAt, undefined);
  assert.equal(node.elapsedMs, undefined);
  assert.deepEqual(controls(node), { steer: false, interrupt: false });
  assert.equal(node.task, "first child");
});

test("durable task prefers the live label, then firstMessage, before the session name", () => {
  const root = session("root", "Main task");
  const child = session("child", "subagent-worker-317e1ca0-1", "root");
  const runs = live("317e1ca0", 0, { label: "Inspect RPC" });
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, child], runs, rpcAvailable: true, polledAt: 2000 });
  assert.equal(tree.nodes[0].task, "Inspect RPC");

  const withoutLabel = buildSubagentTree({ rootId: "root", sessions: [root, child], runs: null, rpcAvailable: false, polledAt: 2000 });
  assert.equal(withoutLabel.nodes[0].task, "first child");
});

test("durable task skips a forked firstMessage cloned from the root or parent", () => {
  const prompt = "检查下，本机是否已经安装一个私募基金净值生成的skills";
  const root = session("root", "Main task", undefined, { firstMessage: prompt });
  const child = session("child", "subagent-worker-317e1ca0-1", "root", { firstMessage: prompt });
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, child], runs: null, rpcAvailable: false, polledAt: 2000 });
  assert.equal(tree.nodes[0].task, "");

  const runs = live("317e1ca0", 0, { label: "PPTX to HTML" });
  const liveTree = buildSubagentTree({ rootId: "root", sessions: [root, child], runs, rpcAvailable: true, polledAt: 2000 });
  assert.equal(liveTree.nodes[0].task, "PPTX to HTML");
});

test("durable task collapses generated boilerplate after the first line", () => {
  const root = session("root", "Main task");
  const child = session("child", "subagent-worker-317e1ca0-1", "root", {
    firstMessage: "Task: run the probe\n\n---\n**Output:**\nwrite to /tmp/main.md\n\n## Acceptance Contract",
  });
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, child], runs: null, rpcAvailable: false, polledAt: 2000 });
  assert.equal(tree.nodes[0].task, "Task: run the probe");
});

test("exact runId/index live state overrides lifecycle, activity, and timing only", () => {
  const root = session("root", "Main task");
  const child = session("child", "subagent-worker-317e1ca0-1", "root", { created: "2026-01-01T00:01:00.000Z" });
  const runs = live("317e1ca0", 0, { agent: "worker", state: "running", activityState: "active_long_running", currentTool: "bash", startedAt: 1000, updatedAt: 1100 });
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, child], runs, rpcAvailable: true, polledAt: 1500 });

  const node = tree.nodes[0];
  assert.equal(node.sessionId, "child");
  assert.equal(node.task, "first child");
  assert.equal(node.state, "running");
  assert.equal(node.activity, "bash");
  assert.equal(node.startedAt, 1000);
  assert.equal(node.elapsedMs, 500);
  assert.deepEqual(controls(node), { steer: true, interrupt: true });
});

test("unmatched live entries become disabled starting placeholders", () => {
  const root = session("root", "Main task");
  const runs = live("deadbeef", 0, { agent: "ghost", state: "running", startedAt: 1000, updatedAt: 1100 });
  const tree = buildSubagentTree({ rootId: "root", sessions: [root], runs, rpcAvailable: true, polledAt: 1500 });

  assert.equal(tree.nodes.length, 1);
  const node = tree.nodes[0];
  assert.equal(node.sessionId, null);
  assert.equal(node.state, "starting");
  assert.equal(node.task, "ghost");
  assert.deepEqual(controls(node), { steer: false, interrupt: false });
});

test("nested live entries attach under the matching durable parent", () => {
  const root = session("root", "Main task");
  const parent = session("parent", "subagent-worker-317e1ca0-1", "root");
  const runs = {
    version: 1,
    entries: [
      { runId: "317e1ca0", index: 0, agent: "worker", state: "running", startedAt: 1000, updatedAt: 1100 },
      { runId: "12ab34cd", index: 0, parentRunId: "317e1ca0", parentIndex: 0, agent: "tester", state: "running", startedAt: 1050, updatedAt: 1080 },
    ],
    total: 2,
    omitted: 0,
  };
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, parent], runs, rpcAvailable: true, polledAt: 1500 });

  const parentNode = tree.nodes[0];
  assert.equal(parentNode.children.length, 1);
  const nested = parentNode.children[0];
  assert.equal(nested.sessionId, null);
  assert.equal(nested.state, "starting");
  assert.equal(nested.runId, "12ab34cd");
  assert.equal(nested.parentSessionId, "parent");
});

test("excludes unrelated forks, other-root subagents, and orphans", () => {
  const root = session("root", "Main task");
  const otherRoot = session("other-root", "Other task");
  const fork = session("fork", "Alternative approach", "root");
  const foreign = session("foreign", "subagent-worker-33333333-0", "other-root");
  const orphan = session("orphan", "subagent-worker-44444444-1");
  const owned = session("owned", "subagent-worker-317e1ca0-1", "root");
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, otherRoot, fork, foreign, orphan, owned], runs: null, rpcAvailable: false, polledAt: 0 });

  assert.deepEqual(tree.nodes.map((node) => node.sessionId), ["owned"]);
});

test("cycles and missing parents stay out of unrelated roots", () => {
  const root = session("root", "Main task");
  const a = session("a", "subagent-worker-11111111-1", "b");
  const b = session("b", "subagent-worker-22222222-1", "a");
  const missing = session("missing", "subagent-worker-33333333-1", "gone");
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, a, b, missing], runs: null, rpcAvailable: false, polledAt: 0 });

  assert.deepEqual(tree.nodes, []);
  assert.equal(collectLiveSubagentRuns("root", [root, a, b, missing], {
    isRunning: () => true,
  }), null);
});

test("fork-owned subagents appear only under their own conversation root", () => {
  const root = session("root", "Main task");
  const fresh = session("fresh", "New conversation");
  const fork = session("fork", "Alternative approach", "root");
  const child = session("child", "subagent-worker-11111111-1", "fork");
  const grand = session("grand", "subagent-reviewer-22222222-1", "child");
  const sessions = [root, fresh, fork, child, grand];

  for (const rootId of ["root", "fresh", "fork"]) {
    const expectedIds = rootId === "fork" ? ["child"] : [];
    for (const status of ["running", "queued"]) {
      const runs = collectLiveSubagentRuns(rootId, sessions, {
        isRunning: () => status === "running",
        getRun: () => ({ status }),
      });
      assert.equal(runs?.entries.length ?? 0, rootId === "fork" ? 2 : 0);
      for (const liveRuns of [null, runs]) {
        const tree = buildSubagentTree({ rootId, sessions, runs: liveRuns, rpcAvailable: true, polledAt: 0 });
        assert.deepEqual(tree.nodes.map((node) => node.sessionId), expectedIds);
        if (rootId === "fork") {
          assert.equal(tree.nodes[0].children[0].sessionId, "grand");
        }
      }
    }
  }
  assert.equal(findOwnedSubagent("fork", "grand", sessions)?.id, "grand");
  assert.equal(findOwnedSubagent("fresh", "child", sessions), null);
});

test("a queued run can be cancelled but not steered", () => {
  const root = session("root", "Main task");
  const queued = session("queued", "subagent-worker-11111111-1", "root");
  const running = session("running", "subagent-worker-22222222-1", "root");
  const paused = session("paused", "subagent-worker-33333333-1", "root");
  const done = session("done", "subagent-worker-44444444-1", "root");
  const runs = {
    version: 1,
    entries: [
      { runId: "11111111", index: 0, agent: "w", state: "queued", startedAt: 1000, updatedAt: 1000 },
      { runId: "22222222", index: 0, agent: "w", state: "running", startedAt: 1000, updatedAt: 1000 },
      { runId: "33333333", index: 0, agent: "w", state: "paused", startedAt: 1000, updatedAt: 1000 },
      { runId: "44444444", index: 0, agent: "w", state: "complete", startedAt: 1000, updatedAt: 1000 },
    ],
    total: 4,
    omitted: 0,
  };
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, queued, running, paused, done], runs, rpcAvailable: true, polledAt: 2000 });

  const byId = new Map(tree.nodes.map((node) => [node.sessionId, node]));
  // Queued children have no live wrapper yet, so steering is impossible, but the
  // controller can still drop them from the queue — the tree must offer that.
  assert.deepEqual(controls(byId.get("queued")), { steer: false, interrupt: true });
  assert.deepEqual(controls(byId.get("running")), { steer: true, interrupt: true });
  assert.deepEqual(controls(byId.get("paused")), { steer: false, interrupt: false });
  assert.deepEqual(controls(byId.get("done")), { steer: false, interrupt: false });
});

test("needs_attention maps from the package activity state", () => {
  const root = session("root", "Main task");
  const child = session("child", "subagent-worker-317e1ca0-1", "root");
  const runs = live("317e1ca0", 0, { state: "running", activityState: "needs_attention", startedAt: 1000, updatedAt: 1100 });
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, child], runs, rpcAvailable: true, polledAt: 1500 });

  const node = tree.nodes[0];
  assert.equal(node.state, "needs_attention");
  assert.equal(node.activity, "needs_attention");
  assert.deepEqual(controls(node), { steer: true, interrupt: true });
});

test("elapsedMs only applies to live non-terminal entries", () => {
  const root = session("root", "Main task");
  const active = session("active", "subagent-worker-11111111-1", "root");
  const done = session("done", "subagent-worker-22222222-1", "root");
  const runs = {
    version: 1,
    entries: [
      { runId: "11111111", index: 0, agent: "w", state: "running", startedAt: 1000, updatedAt: 1100 },
      { runId: "22222222", index: 0, agent: "w", state: "complete", startedAt: 500, updatedAt: 900 },
    ],
    total: 2,
    omitted: 0,
  };
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, active, done], runs, rpcAvailable: true, polledAt: 2000 });

  const byId = new Map(tree.nodes.map((node) => [node.sessionId, node]));
  assert.equal(byId.get("active").elapsedMs, 1000);
  assert.equal(byId.get("done").elapsedMs, undefined);
});

test("sibling order is newest-first by durable creation time, then live start", () => {
  const root = session("root", "Main task");
  const first = session("first", "subagent-worker-11111111-1", "root", { created: "2026-01-01T00:01:00.000Z" });
  const second = session("second", "subagent-worker-22222222-1", "root", { created: "2026-01-01T00:02:00.000Z" });
  const third = session("third", "subagent-worker-33333333-1", "root", { created: "2026-01-01T00:03:00.000Z" });
  const runs = {
    version: 1,
    entries: [
      { runId: "33333333", index: 0, agent: "w", state: "running", startedAt: 500, updatedAt: 600 },
      { runId: "22222222", index: 0, agent: "w", state: "running", startedAt: 400, updatedAt: 600 },
      { runId: "44444444", index: 0, agent: "w", state: "running", startedAt: 100, updatedAt: 600 },
    ],
    total: 3,
    omitted: 0,
  };
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, first, second, third], runs, rpcAvailable: true, polledAt: 2000 });

  // Newest-first by durable creation time: third (00:03), second (00:02),
  // first (00:01), then the unmatched live placeholder whose run started at
  // epoch 100 — far older than any durable creation time on the shared axis.
  assert.deepEqual(tree.nodes.map((node) => node.sessionId), ["third", "second", "first", null]);
});

test("durable and placeholder siblings interleave newest-first on one time axis", () => {
  const T0 = Date.parse("2026-01-01T00:00:00.000Z");
  const root = session("root", "Main task");
  const older = session("older", "subagent-worker-11111111-1", "root", { created: new Date(T0).toISOString() });
  const newer = session("newer", "subagent-worker-22222222-1", "root", { created: new Date(T0 + 2000).toISOString() });
  // A runtime placeholder whose run started between the two durable creation times.
  const runs = {
    version: 1,
    entries: [
      { runId: "99999999", index: 0, agent: "w", state: "running", startedAt: T0 + 1000, updatedAt: T0 + 1000 },
    ],
    total: 1,
    omitted: 0,
  };
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, older, newer], runs, rpcAvailable: true, polledAt: T0 + 3000 });

  // The placeholder is not pinned to either end: it slots between the durable
  // siblings by its own start time.
  assert.deepEqual(tree.nodes.map((node) => node.sessionId), ["newer", null, "older"]);
});

test("a placeholder keeps its sibling position when its durable session appears", () => {
  const T0 = Date.parse("2026-01-01T00:00:00.000Z");
  const root = session("root", "Main task");
  const durable = session("durable", "subagent-worker-11111111-1", "root", { created: new Date(T0).toISOString() });
  const runs = {
    version: 1,
    entries: [
      { runId: "22222222", index: 0, agent: "w", state: "running", startedAt: T0 + 5000, updatedAt: T0 + 5000 },
    ],
    total: 1,
    omitted: 0,
  };
  const before = buildSubagentTree({ rootId: "root", sessions: [root, durable], runs, rpcAvailable: true, polledAt: T0 + 6000 });
  assert.deepEqual(before.nodes.map((node) => node.sessionId), [null, "durable"]);

  // The run's durable session is indexed moments later; created ≈ startedAt,
  // so the node must stay above the older durable sibling instead of jumping.
  const converted = session("converted", "subagent-worker-22222222-1", "root", { created: new Date(T0 + 5100).toISOString() });
  const after = buildSubagentTree({ rootId: "root", sessions: [root, durable, converted], runs, rpcAvailable: true, polledAt: T0 + 6000 });
  assert.deepEqual(after.nodes.map((node) => node.sessionId), ["converted", "durable"]);
  assert.equal(after.nodes[0].state, "running");
  assert.equal(after.nodes[0].startedAt, T0 + 5000);
});

test("nested siblings sort newest-first under durable and placeholder parents", () => {
  const T0 = Date.parse("2026-01-01T00:00:00.000Z");
  const root = session("root", "Main task");
  const parent = session("parent", "subagent-worker-aaaaaaaa-1", "root", { created: new Date(T0).toISOString() });
  const gcNew = session("gc-new", "subagent-worker-bbbbbbbb-1", "parent", { created: new Date(T0 + 2000).toISOString() });
  const gcOld = session("gc-old", "subagent-worker-bbbbbbbb-2", "parent", { created: new Date(T0 + 1000).toISOString() });
  const runs = {
    version: 1,
    entries: [
      { runId: "aaaaaaaa", index: 0, agent: "w", state: "running", startedAt: T0, updatedAt: T0 + 10 },
      { runId: "cccccccc", index: 0, parentRunId: "aaaaaaaa", parentIndex: 0, agent: "w", state: "running", startedAt: T0 + 1500, updatedAt: T0 + 1600 },
      // Placeholder parent with two placeholder children.
      { runId: "dddddddd", index: 0, agent: "w", state: "running", startedAt: T0, updatedAt: T0 + 10 },
      { runId: "eeeeeeee", index: 0, parentRunId: "dddddddd", parentIndex: 0, agent: "w", state: "running", startedAt: T0 + 100, updatedAt: T0 + 200 },
      { runId: "ffffffff", index: 0, parentRunId: "dddddddd", parentIndex: 0, agent: "w", state: "running", startedAt: T0 + 200, updatedAt: T0 + 300 },
    ],
    total: 5,
    omitted: 0,
  };
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, parent, gcNew, gcOld], runs, rpcAvailable: true, polledAt: T0 + 3000 });

  // Top level: the placeholder parent (started T0) and the durable parent
  // (created T0) tie on time; runId "dddddddd" wins the tie-break.
  assert.deepEqual(tree.nodes.map((node) => node.sessionId), [null, "parent"]);

  // Under the durable parent: durable grandchildren interleave with the
  // nested placeholder by creation/start time, newest first.
  const durableParent = tree.nodes[1];
  assert.deepEqual(durableParent.children.map((node) => node.sessionId), ["gc-new", null, "gc-old"]);
  assert.deepEqual(durableParent.children.map((node) => node.runId), ["bbbbbbbb", "cccccccc", "bbbbbbbb"]);

  // Under the placeholder parent: placeholder children by start time.
  const placeholderParent = tree.nodes[0];
  assert.deepEqual(placeholderParent.children.map((node) => node.runId), ["ffffffff", "eeeeeeee"]);
});

test("equal-time siblings fall back to deterministic runId then index tie-breakers", () => {
  const root = session("root", "Main task");
  const sameTime = { created: "2026-01-01T00:00:00.000Z" };
  const sA = session("s-a", "subagent-worker-abcdef12-1", "root", sameTime);
  const sB = session("s-b", "subagent-worker-abcdef12-2", "root", sameTime);
  const sC = session("s-c", "subagent-worker-11111111-1", "root", sameTime);
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, sA, sB, sC], runs: null, rpcAvailable: false, polledAt: 0 });

  // Same creation time: higher runId first ("abcdef12" > "11111111"), then
  // higher index within the same runId (spawn order, newest last spawn first).
  assert.deepEqual(tree.nodes.map((node) => node.sessionId), ["s-b", "s-a", "s-c"]);
});

test("invalid or missing timestamps keep the sibling order deterministic", () => {
  const T0 = Date.parse("2026-01-01T00:00:00.000Z");
  const root = session("root", "Main task");
  const ok = session("ok", "subagent-worker-11111111-1", "root", { created: new Date(T0).toISOString() });
  const broken = session("broken", "subagent-worker-22222222-1", "root", { created: "not-a-date" });
  const brokenLive = session("broken-live", "subagent-worker-77777777-1", "root", { created: "" });
  const runs = {
    version: 1,
    entries: [
      { runId: "77777777", index: 0, agent: "w", state: "running", startedAt: T0 + 3000, updatedAt: T0 + 3000 },
      // Placeholder with no start time at all: treated as newest.
      { runId: "88888888", index: 0, agent: "w", state: "running", updatedAt: T0 + 4000 },
    ],
    total: 2,
    omitted: 0,
  };
  const tree = buildSubagentTree({ rootId: "root", sessions: [root, ok, broken, brokenLive], runs, rpcAvailable: true, polledAt: T0 + 5000 });

  // Missing placeholder start sorts first; a durable node with an unparseable
  // created falls back to its live start; a durable node with no usable
  // timestamp sinks last. Nothing compares as NaN.
  assert.deepEqual(tree.nodes.map((node) => node.sessionId), [null, "broken-live", "ok", "broken"]);
});

test("sibling ordering is stable across rebuilds and input permutations", () => {
  const T0 = Date.parse("2026-01-01T00:00:00.000Z");
  const root = session("root", "Main task");
  const a = session("a", "subagent-worker-11111111-1", "root", { created: new Date(T0).toISOString() });
  const b = session("b", "subagent-worker-22222222-1", "root", { created: new Date(T0 + 1000).toISOString() });
  const c = session("c", "subagent-worker-33333333-1", "root", { created: new Date(T0 + 2000).toISOString() });
  const runs = {
    version: 1,
    entries: [{ runId: "99999999", index: 0, agent: "w", state: "running", startedAt: T0 + 1500, updatedAt: T0 + 1500 }],
    total: 1,
    omitted: 0,
  };
  const expected = ["c", null, "b", "a"];

  const straight = buildSubagentTree({ rootId: "root", sessions: [root, a, b, c], runs, rpcAvailable: true, polledAt: T0 + 3000 });
  assert.deepEqual(straight.nodes.map((node) => node.sessionId), expected);

  const rebuilt = buildSubagentTree({ rootId: "root", sessions: [root, a, b, c], runs, rpcAvailable: true, polledAt: T0 + 4000 });
  assert.deepEqual(rebuilt.nodes.map((node) => node.sessionId), expected);

  const shuffled = buildSubagentTree({ rootId: "root", sessions: [c, root, b, a], runs, rpcAvailable: true, polledAt: T0 + 3000 });
  assert.deepEqual(shuffled.nodes.map((node) => node.sessionId), expected);
});

test("rebuilding without live data keeps the complete durable tree", () => {
  const root = session("root", "Main task");
  const child = session("child", "subagent-worker-317e1ca0-1", "root");
  const grand = session("grand", "subagent-reviewer-76fa6d64-6031-4824-8a88-1282c22d9afa-2", "child");
  const liveTree = buildSubagentTree({ rootId: "root", sessions: [root, child, grand], runs: live("317e1ca0", 0), rpcAvailable: true, polledAt: 2000 });
  const rebuilt = buildSubagentTree({ rootId: "root", sessions: [root, child, grand], runs: null, rpcAvailable: false, polledAt: 2500 });

  assert.equal(liveTree.nodes.length, 1);
  assert.equal(rebuilt.nodes.length, 1);
  assert.equal(rebuilt.nodes[0].children.length, 1);
  assert.equal(rebuilt.nodes[0].children[0].sessionId, "grand");
  assert.equal(rebuilt.nodes[0].children[0].state, "inactive");
});

test("findOwnedSubagent resolves only subagents owned by the root", () => {
  const root = session("root", "Main task");
  const otherRoot = session("other-root", "Other task");
  const owned = session("owned", "subagent-worker-317e1ca0-1", "root");
  const foreign = session("foreign", "subagent-worker-33333333-0", "other-root");
  const orphan = session("orphan", "subagent-worker-44444444-1");
  const sessions = [root, otherRoot, owned, foreign, orphan];

  assert.equal(findOwnedSubagent("root", "owned", sessions)?.id, "owned");
  assert.equal(findOwnedSubagent("root", "foreign", sessions), null);
  assert.equal(findOwnedSubagent("root", "orphan", sessions), null);
  assert.equal(findOwnedSubagent("root", "missing", sessions), null);
  assert.equal(findOwnedSubagent("root", "root", sessions), null);
});

test("collectLiveSubagentSessionIds returns only active durable children", () => {
  const root = session("root", "Main task");
  const running = session("running", "subagent-worker-c486ba7a-1", "root");
  const attention = session("attention", "subagent-reviewer-76fa6d64-1", "root");
  const done = session("done", "subagent-worker-aaaaaaaa-1", "root");
  const ids = collectLiveSubagentSessionIds(
    [root, running, attention, done],
    {
      version: 1,
      entries: [
        { runId: "c486ba7a", index: 0, agent: "worker", state: "running", updatedAt: 1 },
        { runId: "76fa6d64", index: 0, agent: "reviewer", state: "running", activityState: "needs_attention", updatedAt: 1 },
        { runId: "aaaaaaaa", index: 0, agent: "worker", state: "complete", updatedAt: 1 },
      ],
      total: 3,
      omitted: 0,
    },
  );
  assert.deepEqual([...ids].sort(), ["attention", "running"]);
});
