import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });
const { shouldPollSubagents, hasActiveDescendant, nextTranscriptGeneration, SUBAGENT_POLL_INTERVAL_MS } =
  await jiti.import("./useSubagentTree.ts");

function node(state, children = []) {
  return { sessionId: "x", parentSessionId: "root", runId: "r", agent: "a", task: "t", state, canSteer: false, canInterrupt: false, children };
}

test("polling is enabled for each approved condition and disabled only when all are false", () => {
  assert.equal(shouldPollSubagents({ treeOpen: true, childSelected: false, hasActiveDescendant: false }), true);
  assert.equal(shouldPollSubagents({ treeOpen: false, childSelected: true, hasActiveDescendant: false }), true);
  assert.equal(shouldPollSubagents({ treeOpen: false, childSelected: false, hasActiveDescendant: true }), true);
  assert.equal(shouldPollSubagents({ treeOpen: true, childSelected: true, hasActiveDescendant: true }), true);
  assert.equal(shouldPollSubagents({ treeOpen: false, childSelected: false, hasActiveDescendant: false }), false);
});

test("active descendants are starting, queued, running, or needs_attention only", () => {
  for (const state of ["starting", "queued", "running", "needs_attention"]) {
    assert.equal(hasActiveDescendant([node(state)]), true, state);
  }
  for (const state of ["paused", "complete", "stopped", "failed", "rejected", "inactive"]) {
    assert.equal(hasActiveDescendant([node(state)]), false, state);
  }
  assert.equal(hasActiveDescendant([node("complete", [node("running")])]), true, "nested active child");
  assert.equal(hasActiveDescendant([]), false);
  assert.equal(hasActiveDescendant(undefined), false);
});

test("transcript refreshes only while active and once when work settles", () => {
  const running = { nodes: [node("running")] };
  const complete = { nodes: [node("complete")] };

  assert.equal(nextTranscriptGeneration(null, running, 3), 4);
  assert.equal(nextTranscriptGeneration(running, running, 3), 4);
  assert.equal(nextTranscriptGeneration(running, complete, 3), 4);
  assert.equal(nextTranscriptGeneration(complete, complete, 3), 3);
  assert.equal(nextTranscriptGeneration(null, complete, 3), 3);
  assert.equal(nextTranscriptGeneration(running, null, 3), 3);
});

test("poll interval remains 1500ms; interval refresh is explicitly background-only", async () => {
  assert.equal(SUBAGENT_POLL_INTERVAL_MS, 1_500);
  const source = await readFile(new URL("./useSubagentTree.ts", import.meta.url), "utf8");
  assert.match(source, /setInterval\(\(\) => \{\s*void requestRefresh\(false\);\s*\}, SUBAGENT_POLL_INTERVAL_MS\)/);
  assert.match(source, /if \(!rootId \|\| !pollEligible\) return;/);
  assert.match(source, /clearInterval\(timer\)/);
});

test("GET and POST share snapshot adoption, with exhaustive business equality and generation before reuse", async () => {
  const source = await readFile(new URL("./useSubagentTree.ts", import.meta.url), "utf8");
  const adopt = source.slice(source.indexOf("const adoptSnapshot"), source.indexOf("const requestRefresh"));
  assert.match(adopt, /nextTranscriptGeneration\(/);
  assert.match(adopt, /sameSubagentTreeSnapshot\(/);
  assert.ok(adopt.indexOf("nextTranscriptGeneration(") < adopt.indexOf("sameSubagentTreeSnapshot("));
  assert.match(source, /adoptSnapshot\(tree, sequence\)/);
  assert.match(source, /adoptSnapshot\(controlBody\.data\.tree, sequence\)/);
  const beforeAdoption = source.slice(0, source.indexOf("const adoptSnapshot"));
  assert.doesNotMatch(beforeAdoption, /dataRef\.current = data;/);
});

test("requests have separate root epochs and publication sequences, including guards after body parsing", async () => {
  const source = await readFile(new URL("./useSubagentTree.ts", import.meta.url), "utf8");
  assert.match(source, /epochRef/);
  assert.match(source, /sequenceRef/);
  assert.match(source, /publishedSequenceRef/);
  assert.match(source, /if \(!isCurrent\(\)\) return;/);
  assert.match(source, /setLoading|loading: false/);
});

test("504 remains quiet when busy, keeps live data and only seeds fallback into empty state", async () => {
  const source = await readFile(new URL("./useSubagentTree.ts", import.meta.url), "utf8");
  assert.match(source, /response\.status === 504/);
  assert.match(source, /!dataRef\.current && fallback/);
  assert.match(source, /const busy = body\.busy === true;/);
  assert.match(source, /stale: !busy/);
  assert.match(source, /error: busy \? null : "subagent status timeout"/);
});

test("control sends only action, childSessionId, optional message and falls back to foreground refresh", async () => {
  const source = await readFile(new URL("./useSubagentTree.ts", import.meta.url), "utf8");
  const control = source.slice(source.indexOf("const control = useCallback"));
  assert.match(control, /JSON\.stringify\(\{\s*childSessionId,\s*action,\s*\.\.\.\(message !== undefined \? \{ message \} : \{\}\),\s*\}\)/);
  assert.match(control, /if \(!response\.ok \|\| body\.error\) \{\s*throw new Error/);
  assert.match(control, /inFlightRef\.current = null;\s*await refresh\(\);/);
  assert.doesNotMatch(control, /setData\(|data\.control/);
});

// A deterministic hook scheduler tests the async policy without a browser,
// wall-clock waits, or any real API/session. DOM/Profiler coverage is separate.
const { transpileModule, ModuleKind } = await import("typescript");
const { runInNewContext } = await import("node:vm");
const snapshotModule = await jiti.import("../lib/subagent-snapshot.ts");
const hookSource = await readFile(new URL("./useSubagentTree.ts", import.meta.url), "utf8");
const hookCode = transpileModule(hookSource, { compilerOptions: { module: ModuleKind.CommonJS } }).outputText;

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function snapshot(state = "complete", polledAt = 1, rootSessionId = "root") {
  return { rootSessionId, rpcAvailable: true, nodes: [node(state)], polledAt };
}
function harness(initial = {}) {
  let input = { rootId: "root", treeOpen: true, childSelected: false, ...initial };
  const slots = [], effects = [], timers = new Map(), requests = [];
  let cursor = 0, dirty = false, updates = 0, current, timerId = 0, mounted = true;
  const equalDeps = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    useState(initialValue) {
      const i = cursor++;
      if (!slots[i]) slots[i] = { value: typeof initialValue === "function" ? initialValue() : initialValue };
      return [slots[i].value, (value) => {
        assert.equal(mounted, true, "must not publish after unmount");
        const next = typeof value === "function" ? value(slots[i].value) : value;
        if (!Object.is(next, slots[i].value)) { slots[i].value = next; dirty = true; updates++; }
      }];
    },
    useRef(value) {
      const i = cursor++;
      if (!slots[i]) slots[i] = { current: value };
      return slots[i];
    },
    useCallback(callback, deps) {
      const i = cursor++;
      if (!slots[i] || !equalDeps(slots[i].deps, deps)) slots[i] = { callback, deps };
      return slots[i].callback;
    },
    useEffect(effect, deps) {
      const i = cursor++;
      if (!slots[i] || !equalDeps(slots[i].deps, deps)) {
        const previous = slots[i];
        const slot = slots[i] = { deps };
        effects.push(() => { previous?.cleanup?.(); slot.cleanup = effect(); });
      }
    },
  };
  // The deterministic scheduler commits layout ownership before passive effects.
  // Suspended-render behavior is exercised by the real React DOM suite.
  react.useLayoutEffect = react.useEffect;
  const exports = {};
  runInNewContext(hookCode, {
    exports, Promise, Error,
    require(name) { return name === "react" ? react : snapshotModule; },
    fetch(url, options) { const pending = deferred(); requests.push({ ...pending, url, options }); return pending.promise; },
    setInterval(callback, ms) { assert.equal(ms, 1_500); timers.set(++timerId, callback); return timerId; },
    clearInterval(id) { timers.delete(id); },
  });
  const render = () => {
    cursor = 0; dirty = false;
    current = exports.useSubagentTree(input);
    for (const effect of effects.splice(0)) effect();
  };
  render();
  return {
    get current() { return current; }, get updates() { return updates; }, requests,
    get timers() { return timers.size; },
    async flush() {
      for (let i = 0; i < 20; i++) { await Promise.resolve(); if (dirty) render(); }
    },
    setInput(patch) { input = { ...input, ...patch }; render(); },
    tick() { for (const callback of timers.values()) callback(); },
    respond(index, body, status = 200) {
      requests[index].resolve({ status, ok: status >= 200 && status < 300, json: async () => body });
    },
    unmount() { for (const slot of slots) slot?.cleanup?.(); mounted = false; },
  };
}

test("identical idle background polls schedule zero publications and retain data/polledAt", async () => {
  const h = harness();
  await h.flush();
  assert.equal(h.current.loading, true);
  const first = snapshot();
  h.respond(0, first);
  await h.flush();
  const count = h.updates;
  for (let i = 0; i < 3; i++) {
    h.tick(); await h.flush();
    assert.equal(h.current.loading, false);
    h.respond(i + 1, snapshot("complete", i + 2)); await h.flush();
  }
  assert.equal(h.updates, count);
  assert.equal(h.current.data, first);
  assert.equal(h.current.data.polledAt, 1);
  assert.equal(h.current.transcriptRefreshGeneration, 0);
  h.unmount();
});

test("foreground refresh promotes a coalesced background request and clears its loading", async () => {
  const h = harness();
  h.respond(0, snapshot()); await h.flush();
  h.tick(); await h.flush();
  assert.equal(h.current.loading, false);
  const one = h.current.refresh(), two = h.current.refresh();
  await h.flush();
  assert.equal(h.requests.length, 2);
  assert.equal(h.current.loading, true);
  h.respond(1, snapshot("complete", 2));
  await Promise.all([one, two]); await h.flush();
  assert.equal(h.current.loading, false);
  h.unmount();
});

test("reused active data still bumps every success and terminal transition bumps once", async () => {
  const h = harness();
  const first = snapshot("running");
  h.respond(0, first); await h.flush();
  assert.equal(h.current.transcriptRefreshGeneration, 1);
  h.tick(); h.respond(1, snapshot("running", 2)); await h.flush();
  assert.equal(h.current.data, first);
  assert.equal(h.current.transcriptRefreshGeneration, 2);
  h.tick(); h.respond(2, snapshot("complete", 3)); await h.flush();
  assert.equal(h.current.transcriptRefreshGeneration, 3);
  h.tick(); h.respond(3, snapshot("complete", 4)); await h.flush();
  assert.equal(h.current.transcriptRefreshGeneration, 3);
  h.unmount();
});

test("business changes and successful error recovery publish even when loading stays quiet", async () => {
  const h = harness();
  const first = snapshot();
  h.respond(0, first); await h.flush();
  h.tick(); h.requests[1].reject(new Error("offline")); await h.flush();
  assert.equal(h.current.stale, true);
  assert.equal(h.current.error, "offline");
  h.tick(); h.respond(2, snapshot("complete", 2)); await h.flush();
  assert.equal(h.current.data, first);
  assert.equal(h.current.stale, false);
  assert.equal(h.current.error, null);
  const changed = snapshot("complete", 3);
  changed.nodes[0].elapsedMs = 999;
  changed.nodes[0].canSteer = true;
  h.tick(); h.respond(3, changed); await h.flush();
  assert.equal(h.current.data, changed);
  assert.equal(h.current.loading, false);
  h.unmount();
});

test("504 busy/fallback semantics do not bump generation and never replace a live snapshot", async () => {
  const h = harness();
  const fallback = snapshot("running");
  h.respond(0, { fallback, busy: true }, 504); await h.flush();
  assert.equal(h.current.data, fallback);
  assert.equal(h.current.transcriptRefreshGeneration, 0);
  assert.equal(h.current.error, null);
  assert.equal(h.current.stale, false);
  h.tick(); h.respond(1, { fallback: snapshot("failed", 2), busy: false }, 504); await h.flush();
  assert.equal(h.current.data, fallback);
  assert.equal(h.current.stale, true);
  assert.equal(h.current.error, "subagent status timeout");
  h.tick(); h.respond(2, snapshot("running", 3)); await h.flush();
  assert.equal(h.current.data, fallback);
  assert.equal(h.current.transcriptRefreshGeneration, 1);
  assert.equal(h.current.stale, false);
  assert.equal(h.current.error, null);
  h.unmount();
});

test("newer POST tree wins over earlier GET success/error/504 and uses snapshot reuse", async () => {
  for (const late of ["success", "error", "504", "body"]) {
    const h = harness();
    const first = snapshot();
    h.respond(0, first); await h.flush();
    const get = h.current.refresh(); await h.flush();
    const json = deferred();
    if (late === "body") {
      h.requests[1].resolve({ ok: true, status: 200, json: () => json.promise }); await h.flush();
    }
    const control = h.current.control("interrupt", "x");
    h.respond(2, { success: true, data: { tree: snapshot("complete", 9) } });
    await control; await h.flush();
    assert.equal(h.current.data, first, "POST polledAt-only packet reuses data");
    if (late === "error") h.requests[1].reject(new Error("old error"));
    else if (late === "504") h.respond(1, { busy: false }, 504);
    else if (late === "body") json.resolve(snapshot("failed", 3));
    else h.respond(1, snapshot("failed", 3));
    await get; await h.flush();
    assert.equal(h.current.data, first, late);
    assert.equal(h.current.loading, false, late);
    assert.equal(h.current.error, null, late);
    assert.equal(h.current.stale, false, late);
    h.unmount();
  }
});

test("late old-root GET/POST cannot publish, refresh a new root, or clear its spinner", async () => {
  for (const treePresent of [true, false]) {
    const h = harness();
    const oldControl = h.current.control("steer", "x", "message");
    h.setInput({ rootId: "new" }); await h.flush();
    assert.equal(h.current.data, null);
    assert.equal(h.current.loading, true);
    h.respond(0, snapshot("running"));
    h.respond(1, { success: true, data: treePresent ? { tree: snapshot("running") } : {} });
    await oldControl; await h.flush();
    assert.equal(h.requests.length, 3);
    assert.equal(h.current.data, null);
    assert.equal(h.current.loading, true);
    h.respond(2, snapshot("complete", 2, "new")); await h.flush();
    assert.equal(h.current.data.rootSessionId, "new");
    h.setInput({ rootId: null }); await h.flush();
    assert.equal(h.current.loading, false);
    assert.equal(h.current.data, null);
    assert.equal(h.current.stale, false);
    assert.equal(h.current.error, null);
    assert.equal(h.timers, 0);
    h.unmount();
  }
});

test("late parsed 504 and pending POST are guarded on null-root and unmount", async () => {
  for (const end of ["null", "unmount"]) {
    const h = harness();
    const json = deferred();
    h.requests[0].resolve({ status: 504, ok: false, json: () => json.promise }); await h.flush();
    const control = h.current.control("interrupt", "x");
    if (end === "null") { h.setInput({ rootId: null }); await h.flush(); }
    else h.unmount();
    const count = h.updates;
    json.resolve({ fallback: snapshot("running"), busy: false });
    h.respond(1, { success: true, data: { tree: snapshot("running") } });
    await control; await h.flush();
    assert.equal(h.updates, count);
    if (end === "null") { assert.equal(h.current.data, null); assert.equal(h.current.loading, false); h.unmount(); }
  }
});

test("no-tree POST falls back to a foreground GET, even after a later GET has published", async () => {
  const h = harness();
  h.respond(0, snapshot()); await h.flush();
  const control = h.current.control("steer", "x", "go");
  h.tick(); h.respond(2, snapshot("complete", 2)); await h.flush();
  h.respond(1, { success: true, data: {} }); await h.flush();
  assert.equal(h.requests.length, 4);
  assert.equal(h.current.loading, true);
  h.respond(3, snapshot("complete", 3)); await control; await h.flush();
  assert.equal(h.current.loading, false);
  h.unmount();
});

test("eligibility changes only reconfigure the interval, not issue foreground GETs", async () => {
  const h = harness({ treeOpen: false });
  h.respond(0, snapshot()); await h.flush();
  assert.equal(h.timers, 0);
  h.setInput({ treeOpen: true }); await h.flush();
  assert.equal(h.requests.length, 1);
  assert.equal(h.timers, 1);
  assert.equal(h.current.loading, false);
  h.setInput({ treeOpen: false }); await h.flush();
  assert.equal(h.requests.length, 1);
  assert.equal(h.timers, 0);
  h.unmount();
});

test("POST successes reuse active data, recover errors, and bump generation just like GET", async () => {
  const h = harness();
  const first = snapshot("running");
  h.respond(0, first); await h.flush();
  h.tick(); h.requests[1].reject(new Error("offline")); await h.flush();
  const activeControl = h.current.control("steer", "x", "go");
  h.respond(2, { success: true, data: { tree: snapshot("running", 2) } });
  await activeControl; await h.flush();
  assert.equal(h.current.data, first);
  assert.equal(h.current.error, null);
  assert.equal(h.current.stale, false);
  assert.equal(h.current.transcriptRefreshGeneration, 2);
  const terminalControl = h.current.control("interrupt", "x");
  h.respond(3, { success: true, data: { tree: snapshot("stopped", 3) } });
  await terminalControl; await h.flush();
  assert.equal(h.current.transcriptRefreshGeneration, 3);
  h.unmount();
});

test("no-tree control fences a pending GET and refreshes after acknowledgement", async () => {
  const h = harness();
  h.respond(0, snapshot("running")); await h.flush();
  h.tick(); await h.flush();
  const control = h.current.control("interrupt", "x");
  h.respond(2, { success: true, data: {} }); await h.flush();
  assert.equal(h.requests.length, 4);
  assert.equal(h.current.loading, true);
  h.respond(1, snapshot("running", 2)); await h.flush();
  assert.equal(h.current.loading, true);
  assert.equal(h.current.transcriptRefreshGeneration, 1);
  h.respond(3, snapshot("stopped", 3)); await control; await h.flush();
  assert.equal(h.current.loading, false);
  assert.equal(h.current.data.nodes[0].state, "stopped");
  assert.equal(h.current.transcriptRefreshGeneration, 2);
  h.unmount();
});

test("retained callbacks after unmount cannot start new requests or publish loading", async () => {
  const h = harness();
  h.respond(0, snapshot()); await h.flush();
  const { refresh, control } = h.current;
  const count = h.updates;
  h.unmount();
  await refresh();
  await control("steer", "x");
  assert.equal(h.updates, count);
  assert.equal(h.requests.length, 1);
});

test("active descendant checks and generation tolerate deep terminal trees", () => {
  let child = node("complete");
  const bottom = child;
  for (let i = 0; i < 20_000; i++) child = node("complete", [child]);
  const tree = { nodes: [child] };
  assert.equal(hasActiveDescendant(tree.nodes), false);
  bottom.state = "running";
  assert.equal(hasActiveDescendant(tree.nodes), true);
  assert.equal(nextTranscriptGeneration(tree, tree, 5), 6);
});
