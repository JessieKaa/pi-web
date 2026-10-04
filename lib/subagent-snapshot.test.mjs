import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { sameSubagentTreeSnapshot } = await createJiti(import.meta.url).import("./subagent-snapshot.ts");

function node(overrides = {}) {
  return {
    sessionId: "child", parentSessionId: "root", runId: "run", index: 0,
    agent: "worker", task: "task", state: "complete", activity: "done",
    startedAt: 100, elapsedMs: 200, canSteer: false, canInterrupt: false,
    children: [], ...overrides,
  };
}
function tree(overrides = {}) {
  return { rootSessionId: "root", rpcAvailable: true, unavailableReason: undefined,
    nodes: [node()], polledAt: 300, ...overrides };
}

test("only polledAt is ignored, without mutating either snapshot", () => {
  const previous = tree();
  const next = structuredClone(previous);
  next.polledAt++;
  assert.equal(sameSubagentTreeSnapshot(previous, next), true);
  assert.equal(previous.polledAt, 300);
  assert.equal(next.polledAt, 301);
  assert.equal(sameSubagentTreeSnapshot(null, next), false);
  assert.equal(sameSubagentTreeSnapshot(null, null), true);
  assert.equal(sameSubagentTreeSnapshot(previous, null), false);
});

test("root and RPC metadata changes are business changes", () => {
  for (const patch of [{ rootSessionId: "other" }, { rpcAvailable: false },
    { unavailableReason: "offline" }, { unavailableReason: "not-installed" },
    { unavailableReason: "incompatible" }]) {
    assert.equal(sameSubagentTreeSnapshot(tree(), tree(patch)), false, JSON.stringify(patch));
  }
});

test("every node business field is compared, including placeholder identity and permissions", () => {
  const changes = {
    sessionId: null, parentSessionId: "other", runId: "other", index: 1,
    agent: "other", task: "other", state: "running", activity: "working",
    startedAt: 101, elapsedMs: 201, canSteer: true, canInterrupt: true,
    children: [node({ sessionId: "grandchild" })],
  };
  assert.deepEqual(Object.keys(changes).sort(), Object.keys(node()).sort());
  for (const [key, value] of Object.entries(changes)) {
    assert.equal(sameSubagentTreeSnapshot(tree(), tree({ nodes: [node({ [key]: value })] })), false, key);
  }
  assert.equal(sameSubagentTreeSnapshot(tree({ nodes: [node({ sessionId: null })] }), tree()), false);
  for (const key of ["index", "activity", "startedAt", "elapsedMs"]) {
    const absent = node();
    delete absent[key];
    assert.equal(sameSubagentTreeSnapshot(tree(), tree({ nodes: [absent] })), false, key);
    assert.equal(sameSubagentTreeSnapshot(tree({ nodes: [absent] }), tree({ nodes: [node({ [key]: undefined })] })), true, key);
  }
});

test("root and nested child contents, count, and order matter", () => {
  const a = node({ sessionId: "a" });
  const b = node({ sessionId: "b" });
  assert.equal(sameSubagentTreeSnapshot(tree({ nodes: [a, b] }), tree({ nodes: [b, a] })), false);
  assert.equal(sameSubagentTreeSnapshot(tree({ nodes: [a, b] }), tree({ nodes: [a] })), false);
  const nested = tree({ nodes: [node({ children: [a, b] })] });
  assert.equal(sameSubagentTreeSnapshot(nested, structuredClone(nested)), true);
  assert.equal(sameSubagentTreeSnapshot(nested, tree({ nodes: [node({ children: [b, a] })] })), false);
  assert.equal(sameSubagentTreeSnapshot(nested, tree({ nodes: [node({ children: [a] })] })), false);
  assert.equal(sameSubagentTreeSnapshot(nested, tree({ nodes: [node({ children: [a, node({ ...b, elapsedMs: 201 })] })] })), false);
  assert.equal(sameSubagentTreeSnapshot(tree({ nodes: [] }), tree({ nodes: [] })), true);
});

test("deep trees use an iterative comparison, not recursion or whole-tree serialization", () => {
  let a = node();
  let b = node();
  const bottom = b;
  for (let i = 0; i < 20_000; i++) {
    a = node({ children: [a] });
    b = node({ children: [b] });
  }
  const previous = tree({ nodes: [a] });
  const next = tree({ nodes: [b], polledAt: 999 });
  // Serialization would call this and/or overflow the stack.
  previous.toJSON = next.toJSON = () => { throw new Error("must not serialize"); };
  assert.equal(sameSubagentTreeSnapshot(previous, next), true);
  bottom.activity = "changed at depth";
  assert.equal(sameSubagentTreeSnapshot(previous, next), false);
});
