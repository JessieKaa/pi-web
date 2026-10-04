import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { chromium } from "@playwright/test";
import ts from "typescript";

const require = createRequire(import.meta.url);

// Blank Chromium + the installed React CJS runtime, as in
// ChatWindow.navigation-dom.test.mjs. No app server, bundler, auth, or real API.
async function loadModule(page, id, filename, transpile = false) {
  let code = await readFile(filename, "utf8");
  if (transpile) {
    code = ts.transpileModule(code, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
    } }).outputText;
  }
  await page.evaluate(({ id, code }) => {
    const module = { exports: {} };
    const require = (name) => {
      if (!(name in window.testModules)) throw new Error(`Unknown test module: ${name}`);
      return window.testModules[name];
    };
    new Function("require", "module", "exports", "process", code)(
      require, module, module.exports, { env: { NODE_ENV: "development" } },
    );
    window.testModules[id] = module.exports;
  }, { id, code });
}

async function prepare(page) {
  // Even an accidental escape from the mocked fetch cannot reach a real API.
  await page.route("**/*", (route) => route.abort());
  await page.setContent('<div id="root"></div>');
  await page.evaluate(() => { window.testModules = {}; });
  for (const [id, packageName, file] of [
    ["react", "react", "react.development.js"],
    ["react/jsx-runtime", "react", "react-jsx-runtime.development.js"],
    ["scheduler", "scheduler", "scheduler.development.js"],
    ["react-dom", "react-dom", "react-dom.development.js"],
    ["react-dom/client", "react-dom", "react-dom-client.development.js"],
  ]) {
    await loadModule(page, id, join(dirname(require.resolve(packageName)), "cjs", file));
  }
  const snapshotFile = new URL("../lib/subagent-snapshot.ts", import.meta.url);
  let snapshotExists = true;
  try {
    await readFile(snapshotFile, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    snapshotExists = false;
  }
  if (snapshotExists) {
    // Compile the actual candidate comparator, never a testing replacement.
    await loadModule(page, "@/lib/subagent-snapshot", snapshotFile, true);
    await page.evaluate(() => {
      for (const alias of ["../lib/subagent-snapshot", "../lib/subagent-snapshot.ts",
        "@/lib/subagent-snapshot.ts"]) {
        window.testModules[alias] = window.testModules["@/lib/subagent-snapshot"];
      }
    });
  }
  await loadModule(page, "hook", new URL("./useSubagentTree.ts", import.meta.url), true);
  await page.evaluate(() => {
    const React = window.testModules.react;
    const { createRoot } = window.testModules["react-dom/client"];
    const { flushSync } = window.testModules["react-dom"];
    const { useSubagentTree } = window.testModules.hook;
    const timers = new Map();
    const requests = [];
    const commits = [];
    const operations = new Map();
    let nextTimer = 0;
    let api;
    let root = createRoot(document.getElementById("root"));
    let props = { rootId: "root A/encoded", treeOpen: true, childSelected: false };
    const defer = () => {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };
    window.setInterval = (callback, ms) => {
      const id = ++nextTimer;
      timers.set(id, { callback, ms });
      return id;
    };
    window.clearInterval = (id) => timers.delete(id);
    window.fetch = (url, options = {}) => {
      const response = defer();
      const body = defer();
      requests.push({ url, options, method: options.method ?? "GET", response, body });
      // Deliberately do not honor abort: late responses must still be guarded.
      return response.promise;
    };
    const never = new Promise(() => {});
    function Consumer(input) {
      const value = useSubagentTree(input);
      React.useLayoutEffect(() => {
        api = value;
        commits.push({ ...value, rootId: input.rootId });
      });
      if (input.suspend) throw never;
      return null;
    }
    const element = () => React.createElement(React.Suspense,
      { fallback: React.createElement("span", { "data-test-fallback": true }, "suspended") },
      React.createElement(Consumer, props));
    const check = (condition, message) => {
      if (!condition) throw new Error(message);
    };
    const equal = (actual, expected, message) => {
      check(Object.is(actual, expected), `${message}: expected ${String(expected)}, got ${String(actual)}`);
    };
    // Separate turns force the loading commit to be observable BEFORE the
    // manually released response. Synchronous fixture batching cannot hide it.
    const tick = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync(() => {});
    };
    const render = async (updates = {}) => {
      props = { ...props, ...updates };
      flushSync(() => root.render(element()));
      await tick();
    };
    const start = (label, callback) => {
      let promise;
      flushSync(() => { promise = callback(); });
      check(promise && typeof promise.then === "function", `${label} must return a Promise`);
      const result = { state: "pending" };
      operations.set(label, result);
      promise.then((value) => Object.assign(result, { state: "fulfilled", value }),
        (error) => Object.assign(result, { state: "rejected", error: error.message }));
    };
    const headers = (index, status = 200) => {
      const request = requests[index];
      check(request, `missing request ${index}`);
      request.response.resolve({ status, ok: status >= 200 && status < 300,
        json: () => request.body.promise });
    };
    const json = (index, body) => requests[index].body.resolve(structuredClone(body));
    const respond = async (index, body, status = 200) => {
      headers(index, status);
      json(index, body);
      await tick();
    };
    const poll = async () => {
      equal(timers.size, 1, "exactly one poll interval");
      const [{ callback, ms }] = timers.values();
      equal(ms, 1500, "poll interval is 1500ms");
      const before = requests.length;
      callback();
      await tick();
      return { before, index: requests.length - 1 };
    };
    const node = (state = "complete", overrides = {}) => ({
      sessionId: "child", parentSessionId: props.rootId, runId: "run-1", index: 0,
      agent: "reviewer", task: "review", state, activity: "reviewing", startedAt: 100,
      elapsedMs: 200, canSteer: state === "running", canInterrupt: state === "running",
      children: [], ...overrides,
    });
    const tree = (state = "complete", overrides = {}) => ({
      rootSessionId: props.rootId, rpcAvailable: true, nodes: [node(state)], polledAt: 1,
      ...overrides,
    });
    const boot = async (snapshot = tree()) => {
      await render();
      equal(requests.length, 1, "initial GET");
      equal(api.loading, true, "first refresh shows loading before response");
      equal(api.data, null, "no optimistic initial tree");
      equal(requests[0].method, "GET", "initial request method");
      equal(requests[0].url, `/api/agent/${encodeURIComponent(props.rootId)}/subagents`, "encoded root URL");
      equal(requests[0].options.cache, "no-store", "GET disables cache");
      await respond(0, snapshot);
      equal(api.loading, false, "initial request finishes loading");
      return api.data;
    };
    window.h = {
      get api() { return api; }, requests, commits, timers, operations,
      check, equal, tick, render, start, headers, json, respond, poll, node, tree, boot,
      transition: async (updates) => {
        props = { ...props, ...updates };
        React.startTransition(() => root.render(element()));
        await tick();
      },
      refresh: (label = "refresh") => start(label, () => api.refresh()),
      control: (label = "control", action = "steer", ...messages) =>
        start(label, () => api.control(action, "child", messages.length ? messages[0] : "new direction")),
      reject: async (index, message = "network down") => {
        requests[index].response.reject(new Error(message));
        await tick();
      },
      unmount: async () => { flushSync(() => root.unmount()); await tick(); },
      remount: async (updates = {}) => {
        root = createRoot(document.getElementById("root"));
        await render(updates);
      },
    };
  });
}

const scenarios = [
  ["public refresh Promise, explicit loading, and simultaneous refresh coalescing", async () => {
    const h = window.h;
    await h.boot();
    const initialCommits = h.commits.map((commit) => commit.loading);
    const firstRefreshCommit = h.commits.length;
    const count = h.requests.length;
    h.refresh("one");
    h.refresh("two");
    await h.tick();
    h.equal(h.requests.length, count + 1, "two explicit callers issue one GET");
    h.equal(h.api.loading, true, "explicit refresh has its own loading commit");
    h.equal(h.operations.get("one").state, "pending", "refresh waits for GET");
    await h.respond(count, h.tree("complete", { polledAt: 2 }));
    for (const label of ["one", "two"]) {
      h.equal(h.operations.get(label).state, "fulfilled", "coalesced caller fulfilled");
      h.equal(h.operations.get(label).value, undefined, "Promise<void> result");
    }
    h.equal(h.api.loading, false, "explicit refresh clears loading");
    return {
      initialLoadingCommits: initialCommits,
      explicitRefreshLoadingCommits: h.commits.slice(firstRefreshCommit).map((commit) => commit.loading),
      explicitRefreshGETs: h.requests.length - count,
    };
  }],
  ["settled root change performs a foreground refresh and clears the previous tree", async () => {
    const h = window.h;
    await h.boot();
    const count = h.commits.length;
    await h.render({ rootId: "root-B" });
    h.equal(h.requests.length, 2, "settled root change makes a new GET");
    h.equal(h.api.data, null, "new root clears previous settled tree");
    h.equal(h.api.loading, true, "root change commits foreground loading before response");
    h.equal(h.api.stale, false, "new root has no stale flag");
    h.equal(h.api.error, null, "new root has no error");
    await h.respond(1, h.tree());
    h.equal(h.api.data.rootSessionId, "root-B", "new root data adopted");
    h.equal(h.api.loading, false, "root GET ends foreground loading");
    return { rootChangeLoadingCommits: h.commits.slice(count).map((commit) => commit.loading), rootGETs: 1 };
  }],
  ["unchanged terminal and empty polls ignore polledAt: stable data and zero consumer commits", async () => {
    const h = window.h;
    await h.boot();
    const metrics = [];
    for (const empty of [false, true]) {
      if (empty) {
        const { index } = await h.poll();
        await h.respond(index, h.tree("complete", { nodes: [], polledAt: 5 }));
      }
      const reference = h.api.data;
      const count = h.commits.length;
      for (let i = 0; i < 3; i++) {
        const { before, index } = await h.poll();
        h.equal(h.requests.length, before + 1, "poll really sent GET");
        h.equal(h.api.loading, false, "background poll never sets loading");
        h.equal(h.commits.length, count, "zero commits while poll pending");
        await h.respond(index, { ...reference, polledAt: 10 + i });
        h.equal(h.api.data, reference, "unchanged poll preserves exact data object");
        h.equal(h.api.data.polledAt, reference.polledAt, "ignored poll clock does not mutate object");
        h.equal(h.api.transcriptRefreshGeneration, 0, "idle transcript does not refresh");
        h.equal(h.commits.length, count, "zero idle consumer commits after poll");
      }
      metrics.push({ snapshot: empty ? "empty" : "terminal", intervalGETs: 3,
        consumerCommits: h.commits.length - count, loadingCommits: 0 });
    }
    return { backgroundIdle: metrics };
  }],
  ["equal active polls reuse data but bump transcript, then active-to-terminal bumps once", async () => {
    const h = window.h;
    const active = await h.boot(h.tree("running"));
    h.equal(h.api.transcriptRefreshGeneration, 1, "initial active bump");
    const repeatCommits = [];
    for (let i = 0; i < 2; i++) {
      const pendingCommits = h.commits.length;
      const { index } = await h.poll();
      h.equal(h.api.loading, false, "active background request stays quiet");
      h.equal(h.commits.length, pendingCommits, "no active commit before response");
      const before = h.commits.length;
      await h.respond(index, { ...active, polledAt: 2 + i });
      h.equal(h.api.data, active, "active same snapshot retains reference");
      h.equal(h.api.transcriptRefreshGeneration, 2 + i, "equal active snapshot still bumps");
      h.check(h.commits.length > before, "generation change actually committed");
      h.check(h.commits.slice(before).every((commit) => !commit.loading), "active response commits never toggle loading");
      repeatCommits.push(h.commits.length - before);
    }
    const beforeElapsed = h.commits.length;
    const elapsed = await h.poll();
    const updated = structuredClone(active);
    updated.nodes[0].elapsedMs += 1500;
    updated.polledAt = 4;
    await h.respond(elapsed.index, updated);
    h.check(h.api.data !== active, "active elapsed change must not reuse data");
    h.equal(h.api.data.nodes[0].elapsedMs, updated.nodes[0].elapsedMs, "active elapsed change applied");
    h.equal(h.api.transcriptRefreshGeneration, 4, "elapsed update also advances active generation");
    const elapsedCommits = h.commits.length - beforeElapsed;
    const { index } = await h.poll();
    await h.respond(index, h.tree("complete", { polledAt: 5 }));
    h.equal(h.api.transcriptRefreshGeneration, 5, "final terminal transition bump");
    const terminal = h.api.data;
    const count = h.commits.length;
    const last = await h.poll();
    await h.respond(last.index, { ...terminal, polledAt: 6 });
    h.equal(h.api.data, terminal, "terminal equality retains reference");
    h.equal(h.api.transcriptRefreshGeneration, 5, "terminal-to-terminal does not bump");
    h.equal(h.commits.length, count, "terminal repeat has zero commits");
    return { activeRepeatConsumerCommits: repeatCommits, activeRepeatGenerationBumps: 2,
      activeElapsedConsumerCommits: elapsedCommits, activeElapsedReusedData: false,
      terminalRepeatConsumerCommits: h.commits.length - count };
  }],
  ["business-field changes (including elapsed, nested nodes, capabilities and ordering) publish", async () => {
    const h = window.h;
    await h.boot(h.tree("complete", { nodes: [
      h.node("complete", { children: [h.node("complete", { sessionId: "nested", parentSessionId: "child" })] }),
      h.node("complete", { sessionId: "sibling", runId: "run-2", index: 1 }),
    ] }));
    const mutations = [
      (t) => { t.nodes[0].elapsedMs++; },
      (t) => { t.nodes[0].children[0].elapsedMs++; },
      (t) => { t.nodes[0].activity = "done"; },
      (t) => { t.nodes[0].startedAt++; },
      (t) => { t.nodes[0].task = "another task"; },
      (t) => { t.nodes[0].agent = "another agent"; },
      (t) => { t.nodes[0].runId = "another run"; },
      (t) => { t.nodes[0].index = 7; },
      (t) => { t.nodes[0].sessionId = null; },
      (t) => { t.nodes[0].parentSessionId = "another parent"; },
      (t) => { t.nodes[0].canSteer = true; },
      (t) => { t.nodes[0].canInterrupt = true; },
      (t) => { t.nodes[0].state = "failed"; },
      (t) => { t.rpcAvailable = false; t.unavailableReason = "offline"; },
      (t) => { t.unavailableReason = "incompatible"; },
      (t) => { t.nodes.reverse(); },
      (t) => { t.nodes[1].children.push(h.node("complete", { sessionId: "nested-2" })); },
      (t) => { t.nodes[1].children.reverse(); },
      (t) => { t.nodes[1].children.pop(); },
    ];
    for (const [i, mutate] of mutations.entries()) {
      const previous = h.api.data;
      const next = structuredClone(previous);
      next.polledAt++;
      mutate(next);
      const { index } = await h.poll();
      await h.respond(index, next);
      h.check(h.api.data !== previous, `business change ${i} must not be deduplicated`);
      h.equal(JSON.stringify(h.api.data), JSON.stringify(next), `business change ${i} applied`);
      h.equal(h.api.transcriptRefreshGeneration, 0, "terminal business updates do not bump transcript");
    }
  }],
  ["explicit refresh promotes a background in-flight GET without making a second request", async () => {
    const h = window.h;
    const reference = await h.boot();
    const { before, index } = await h.poll();
    h.equal(h.api.loading, false, "pending background request is quiet");
    const count = h.commits.length;
    h.refresh("promoted");
    h.refresh("also-promoted");
    await h.tick();
    h.equal(h.api.loading, true, "explicit caller promotes existing GET to loading");
    h.check(h.commits.length > count, "promotion has a committed loading state");
    h.equal(h.requests.length, before + 1, "promotion coalesces, no second GET");
    h.equal(h.operations.get("promoted").state, "pending", "promoted caller awaits shared response");
    await h.respond(index, { ...reference, polledAt: 9 });
    h.equal(h.api.data, reference, "promoted identical response retains data");
    h.equal(h.api.loading, false, "promoted request finishes loading");
    h.equal(h.operations.get("promoted").state, "fulfilled", "promoted Promise completes");
    h.equal(h.operations.get("also-promoted").state, "fulfilled", "second promoted caller completes");
  }],
  ["closed idle root does not poll; child selection and active descendants enable one timer", async () => {
    const h = window.h;
    await h.render({ treeOpen: false });
    await h.respond(0, h.tree());
    h.equal(h.timers.size, 0, "closed idle tree has no interval");
    await h.render({ childSelected: true });
    h.equal(h.timers.size, 1, "selected child enables interval");
    // Some implementations refresh on eligibility changes. Settle that GET.
    if (h.requests.length > 1) await h.respond(1, h.tree());
    await h.render({ childSelected: false });
    h.equal(h.timers.size, 0, "deselect removes timer");
    h.refresh();
    await h.respond(h.requests.length - 1, h.tree("running"));
    h.equal(h.timers.size, 1, "active descendant enables polling with closed tree");
    if (h.api.loading) await h.respond(h.requests.length - 1, h.tree("running"));
    const { index } = await h.poll();
    await h.respond(index, h.tree());
    h.equal(h.timers.size, 0, "terminal transition disables interval when closed");
  }],
  ...["success", "network failure", "504 fallback", "late success JSON", "late 504 JSON"].map((mode) => [
    `root change: old GET ${mode} cannot publish or clear the new loading`,
    async (mode) => {
      const h = window.h;
      await h.render();
      const oldTree = h.tree("running");
      if (mode.startsWith("late")) {
        h.headers(0, mode.includes("504") ? 504 : 200);
        await h.tick();
      }
      await h.render({ rootId: "root-B" });
      h.equal(h.requests.length, 2, "new root starts independent GET");
      h.equal(h.api.data, null, "new root clears data");
      h.equal(h.api.loading, true, "root change displays loading");
      const count = h.commits.length;
      const gen = h.api.transcriptRefreshGeneration;
      if (mode === "network failure") await h.reject(0);
      else if (mode === "504 fallback") await h.respond(0, { fallback: oldTree, busy: false }, 504);
      else if (mode.startsWith("late")) {
        h.json(0, mode.includes("504") ? { fallback: oldTree, busy: false } : oldTree);
        await h.tick();
      } else await h.respond(0, oldTree);
      h.equal(h.api.data, null, "old response cannot publish tree");
      h.equal(h.api.loading, true, "old finally cannot clear current loading");
      h.equal(h.api.stale, false, "old error cannot mark current root stale");
      h.equal(h.api.error, null, "old error cannot leak");
      h.equal(h.api.transcriptRefreshGeneration, gen, "old response cannot bump transcript");
      h.equal(h.commits.length, count, "old response has no consumer commit");
      await h.respond(1, h.tree());
      h.equal(h.api.data.rootSessionId, "root-B", "new root response publishes");
      h.equal(h.api.loading, false, "new GET clears its own loading");
    }, mode,
  ]),
  ["A-to-B-to-A root changes invalidate the original A GET and POST", async () => {
    const h = window.h;
    await h.render();
    const oldTree = h.tree("running");
    h.control("original-A");
    await h.render({ rootId: "root-B" });
    await h.render({ rootId: "root A/encoded" });
    h.equal(h.requests.length, 4, "each root scope has its own request");
    const count = h.commits.length;
    const gen = h.api.transcriptRefreshGeneration;
    await h.respond(0, oldTree);
    await h.respond(1, { success: true, data: { tree: oldTree } });
    h.equal(h.api.data, null, "same root id does not authorize old scope responses");
    h.equal(h.api.loading, true, "original A cannot clear latest A loading");
    h.equal(h.api.transcriptRefreshGeneration, gen, "original A cannot bump latest A transcript");
    h.equal(h.commits.length, count, "original A response has no commit");
    await h.respond(2, { ...oldTree, rootSessionId: "root-B" });
    h.equal(h.api.data, null, "middle B response also ignored");
    await h.respond(3, h.tree());
    h.equal(h.api.data.rootSessionId, "root A/encoded", "latest A response publishes normally");
    h.equal(h.api.loading, false, "latest A request clears loading");
  }],
  ["root null clears loading, cancels intervals, and makes late GET inert", async () => {
    const h = window.h;
    await h.render();
    const oldTree = h.tree("running");
    await h.render({ rootId: null });
    h.equal(h.api.data, null, "null root has no data");
    h.equal(h.api.loading, false, "null root clears pending loading immediately");
    h.equal(h.timers.size, 0, "null root has no timer");
    const count = h.commits.length;
    await h.respond(0, oldTree);
    h.equal(h.commits.length, count, "late GET does not commit after null root");
    h.refresh("null-refresh");
    h.control("null-control");
    await h.tick();
    h.equal(h.requests.length, 1, "null operations do not request");
    h.equal(h.operations.get("null-refresh").state, "fulfilled", "null refresh remains Promise<void>");
    h.equal(h.operations.get("null-control").state, "rejected", "null control reports missing root");
  }],
  ...[true, false].map((withTree) => [
    `unmount clears timers; old GET and POST ${withTree ? "with tree" : "without tree"} cannot affect a fresh mount`,
    async (withTree) => {
      const h = window.h;
      await h.render();
      const oldTree = h.tree("running");
      h.control("old-control");
      await h.tick();
      h.equal(h.requests.length, 2, "GET and POST both pending before unmount");
      await h.unmount();
      h.equal(h.timers.size, 0, "unmount cleans interval");
      const count = h.commits.length;
      await h.remount({ rootId: "root-B" });
      const newCount = h.commits.length;
      h.check(newCount > count, "new consumer actually mounted");
      await h.respond(0, oldTree);
      await h.respond(1, { success: true, data: withTree ? { tree: oldTree } : {} });
      h.equal(h.requests.length, 3, "unmounted POST cannot start a fallback GET");
      h.equal(h.commits.length, newCount, "unmounted responses have no observable commits");
      h.equal(h.api.data, null, "fresh consumer is not contaminated");
      h.equal(h.api.loading, true, "fresh pending GET still loading");
      await h.respond(2, h.tree());
      h.equal(h.api.data.rootSessionId, "root-B", "fresh mount response publishes");
    }, withTree,
  ]),
  ["504 busy/fallback preserves the last snapshot and normal recovery clears errors", async () => {
    const h = window.h;
    await h.render();
    const fallback = h.tree();
    await h.respond(0, { busy: true, fallback }, 504);
    h.equal(h.api.loading, false, "504 finishes initial loading");
    h.equal(JSON.stringify(h.api.data), JSON.stringify(fallback), "first fallback adopted");
    h.equal(h.api.stale, false, "busy timeout is not stale");
    h.equal(h.api.error, null, "busy timeout is quiet");
    const reference = h.api.data;
    const { index } = await h.poll();
    await h.respond(index, { busy: false, fallback: h.tree("failed") }, 504);
    h.equal(h.api.data, reference, "later fallback cannot replace existing snapshot");
    h.equal(h.api.stale, true, "nonbusy timeout marks stale");
    h.equal(h.api.error, "subagent status timeout", "timeout message");
    const busy = await h.poll();
    await h.respond(busy.index, { busy: true }, 504);
    h.equal(h.api.data, reference, "busy preserves live snapshot");
    h.equal(h.api.stale, false, "busy clears timeout stale");
    h.equal(h.api.error, null, "busy clears timeout error");
    const healthy = await h.poll();
    await h.respond(healthy.index, h.tree("complete", { nodes: [], polledAt: 3 }));
    h.equal(h.api.data.nodes.length, 0, "normal response resumes publication");
    h.equal(h.api.loading, false, "recovery finishes loading");
    h.equal(h.api.stale, false, "healthy response not stale");
    h.equal(h.api.error, null, "healthy response no error");
  }],
  ["network failure and HTTP error recover on later GET without losing live data", async () => {
    const h = window.h;
    const reference = await h.boot();
    const failed = await h.poll();
    await h.reject(failed.index);
    h.equal(h.api.data, reference, "network failure preserves snapshot");
    h.equal(h.api.stale, true, "network failure marks stale");
    h.equal(h.api.error, "network down", "network message exposed");
    h.equal(h.api.loading, false, "failure clears loading");
    const http = await h.poll();
    await h.respond(http.index, {}, 503);
    h.equal(h.api.error, "HTTP 503", "HTTP failure exposed");
    const recovered = await h.poll();
    await h.respond(recovered.index, h.tree("complete", { nodes: [], polledAt: 7 }));
    h.equal(h.api.error, null, "recovery clears error");
    h.equal(h.api.stale, false, "recovery clears stale");
    h.equal(h.api.loading, false, "recovery not loading");
    h.equal(h.api.data.nodes.length, 0, "recovery data applied");
  }],
  ["POST equal active tree reuses reference, still bumps generation, and issues no GET", async () => {
    const h = window.h;
    const reference = await h.boot(h.tree("running"));
    const count = h.commits.length;
    h.control("steer");
    await h.tick();
    h.equal(h.requests.length, 2, "control issues one POST only");
    h.equal(h.requests[1].method, "POST", "control method");
    h.equal(h.requests[1].options.headers["Content-Type"], "application/json", "POST content type");
    h.equal(h.requests[1].options.body,
      JSON.stringify({ childSessionId: "child", action: "steer", message: "new direction" }), "POST payload preserved");
    h.equal(h.commits.length, count, "POST does not optimistically commit");
    await h.respond(1, { success: true, data: { tree: { ...reference, polledAt: 9 } } });
    h.equal(h.operations.get("steer").state, "fulfilled", "control Promise fulfilled");
    h.equal(h.operations.get("steer").value, undefined, "control result is void");
    h.equal(h.requests.length, 2, "tree-bearing POST skips GET");
    h.equal(h.api.data, reference, "POST uses same snapshot comparator");
    h.equal(h.api.transcriptRefreshGeneration, 2, "equal POST active snapshot bumps generation");
    h.control("interrupt", "interrupt", undefined);
    await h.respond(2, { success: true, data: { tree: h.tree("stopped") } });
    h.equal(h.api.transcriptRefreshGeneration, 3, "POST terminal transition final bump");
    h.equal(h.api.data.nodes[0].state, "stopped", "POST terminal state adopted");
  }],
  ["POST equal terminal tree has zero consumer commits", async () => {
    const h = window.h;
    const reference = await h.boot();
    const count = h.commits.length;
    h.control();
    await h.respond(1, { success: true, data: { tree: { ...reference, polledAt: 10 } } });
    h.equal(h.api.data, reference, "equal terminal POST keeps reference");
    h.equal(h.api.transcriptRefreshGeneration, 0, "terminal POST no generation bump");
    h.equal(h.commits.length, count, "terminal equivalent POST no consumer commit");
    h.equal(h.requests.length, 2, "no redundant GET");
  }],
  ["POST without tree awaits GET; failed controls reject without optimistic state", async () => {
    const h = window.h;
    const reference = await h.boot();
    h.control("without-tree", "interrupt", undefined);
    await h.tick();
    h.equal(h.requests[1].options.body,
      JSON.stringify({ childSessionId: "child", action: "interrupt" }), "absent message omitted");
    await h.respond(1, { success: true, data: { action: "interrupt", childSessionId: "child" } });
    h.equal(h.requests.length, 3, "no-tree POST falls back to GET");
    h.equal(h.requests[2].method, "GET", "fallback method GET");
    h.equal(h.api.loading, true, "fallback is explicit loading");
    h.equal(h.api.data, reference, "pending fallback preserves live data");
    h.equal(h.operations.get("without-tree").state, "pending", "control awaits fallback GET");
    await h.respond(2, h.tree("stopped"));
    h.equal(h.operations.get("without-tree").state, "fulfilled", "fallback resolves control");
    const after = h.api.data;
    const count = h.commits.length;
    h.control("failed-control");
    await h.respond(3, { error: "cannot steer terminal" }, 409);
    h.equal(h.operations.get("failed-control").state, "rejected", "control failure rejects");
    h.equal(h.operations.get("failed-control").error, "cannot steer terminal", "control error exposed to caller");
    h.equal(h.api.data, after, "control error never mutates lifecycle");
    h.equal(h.commits.length, count, "control error no optimistic commit");
    h.equal(h.requests.length, 4, "control error no follow-up GET");
  }],
  ...[true, false].map((withTree) => [
    `late old-root POST ${withTree ? "with tree" : "without tree"} cannot contaminate the new root`,
    async (withTree) => {
      const h = window.h;
      await h.boot();
      const oldTree = h.tree("running");
      h.control("old-post");
      await h.tick();
      await h.render({ rootId: "root-B" });
      h.equal(h.requests.length, 3, "new root GET starts despite old POST");
      const count = h.commits.length;
      const gen = h.api.transcriptRefreshGeneration;
      await h.respond(1, { success: true, data: withTree ? { tree: oldTree } : {} });
      h.equal(h.requests.length, 3, "obsolete no-tree POST cannot launch fallback GET");
      h.equal(h.api.data, null, "old POST cannot publish into new root");
      h.equal(h.api.loading, true, "old POST cannot clear new loading");
      h.equal(h.api.transcriptRefreshGeneration, gen, "old POST cannot bump new transcript");
      h.equal(h.commits.length, count, "obsolete POST has zero commits");
      h.equal(h.operations.get("old-post").state, "fulfilled", "obsolete control does not wait on new root GET");
      await h.respond(2, h.tree());
      h.equal(h.api.data.rootSessionId, "root-B", "new root finishes normally");
      h.equal(h.operations.get("old-post").state, "fulfilled", "obsolete successful control settles");
    }, withTree,
  ]),
  ...[true, false].map((withTree) => [
    `old-root POST ${withTree ? "with tree" : "without tree"} arriving after new root settled is ignored`,
    async (withTree) => {
      const h = window.h;
      await h.boot();
      const oldTree = h.tree("running");
      h.control("old-post");
      await h.render({ rootId: "root-B" });
      await h.respond(2, h.tree());
      const reference = h.api.data;
      const count = h.commits.length;
      const gen = h.api.transcriptRefreshGeneration;
      await h.respond(1, { success: true, data: withTree ? { tree: oldTree } : {} });
      h.equal(h.requests.length, 3, "old control cannot request after new root GET settled");
      h.equal(h.api.data, reference, "old control cannot overwrite settled new root");
      h.equal(h.api.loading, false, "old control cannot toggle settled root loading");
      h.equal(h.api.transcriptRefreshGeneration, gen, "old control cannot refresh new transcript");
      h.equal(h.commits.length, count, "old control does not commit");
      h.equal(h.operations.get("old-post").state, "fulfilled", "obsolete successful control settles");
    }, withTree,
  ]),
  ...["network failure", "504 fallback", "late 504 JSON"].map((mode) => [
    `old GET ${mode} cannot mark a newer POST snapshot stale`,
    async (mode) => {
      const h = window.h;
      await h.boot();
      const { index } = await h.poll();
      if (mode.startsWith("late")) { h.headers(index, 504); await h.tick(); }
      h.control();
      await h.respond(h.requests.length - 1, { success: true, data: { tree: h.tree("running") } });
      const reference = h.api.data;
      const count = h.commits.length;
      const gen = h.api.transcriptRefreshGeneration;
      if (mode === "network failure") await h.reject(index);
      else if (mode.startsWith("late")) {
        h.json(index, { busy: false, fallback: h.tree("failed") });
        await h.tick();
      } else await h.respond(index, { busy: false, fallback: h.tree("failed") }, 504);
      h.equal(h.api.data, reference, "old failed GET preserves POST tree");
      h.equal(h.api.stale, false, "old GET cannot mark POST stale");
      h.equal(h.api.error, null, "old GET cannot attach error to POST tree");
      h.equal(h.api.transcriptRefreshGeneration, gen, "obsolete failure cannot bump generation");
      h.equal(h.commits.length, count, "obsolete failed GET has no commits");
    }, mode,
  ]),
  ...["running", "complete"].map((state) => [
    `same-root Suspense hide/reveal retains the ${state} snapshot and reconnects refresh`,
    async (state) => {
      const h = window.h;
      await h.render({ treeOpen: false });
      await h.respond(0, h.tree(state));
      // This snapshot enables a previously absent interval in a passive effect.
      // Wait for that committed effect before checking hide/reveal ownership.
      await new Promise((resolve) => setTimeout(resolve, 40));
      await h.tick();
      const reference = h.api.data;
      const generation = h.api.transcriptRefreshGeneration;
      h.equal(h.timers.size, state === "running" ? 1 : 0, "initial active-only eligibility");
      await h.render({ suspend: true });
      h.check(document.querySelector("[data-test-fallback]"), "Suspense fallback actually commits");
      await h.render({ suspend: false });
      h.equal(document.querySelector("[data-test-fallback]"), null, "same-root reveal commits");
      h.equal(h.api.data, reference, "reveal retains the published snapshot");
      h.equal(h.api.loading, false, "known snapshot reconnect is quiet");
      h.equal(h.timers.size, state === "running" ? 1 : 0, "active-only polling survives reveal");
      h.equal(h.requests.length, 2, "reconnect refresh starts even without passive-effect replay");
      await h.respond(1, h.tree(state, { polledAt: 2 }));
      h.equal(h.api.data, reference, "equivalent reconnect retains reference");
      h.equal(h.api.transcriptRefreshGeneration, generation + (state === "running" ? 1 : 0), "reconnect preserves generation policy");
    }, state,
  ]),
  ["same-root reveal replaces a pending initial GET invalidated by Suspense hide", async () => {
    const h = window.h;
    await h.render({ treeOpen: false });
    await h.render({ suspend: true });
    h.check(document.querySelector("[data-test-fallback]"), "fallback commits while initial GET is pending");
    await h.respond(0, h.tree("complete"));
    await h.render({ suspend: false });
    h.equal(h.requests.length, 2, "reveal restarts invalidated initial request");
    h.equal(h.api.data, null, "hidden response cannot publish");
    h.equal(h.api.loading, true, "replacement remains foreground");
    await h.respond(1, h.tree("complete"));
    h.equal(h.api.data.nodes[0].state, "complete", "replacement publishes fresh snapshot");
    h.equal(h.api.loading, false, "replacement completes loading");
  }],
  ["an uncommitted suspended root render cannot invalidate the visible root request", async () => {
    const h = window.h;
    await h.render({ treeOpen: false });
    h.equal(h.api.rootId, undefined, "public hook has no internal root field");
    h.equal(h.requests.length, 1, "visible root initial GET pending");
    h.equal(h.api.loading, true, "visible root loading");
    const oldRoot = "root A/encoded";
    await h.transition({ rootId: "root-B", suspend: true });
    h.equal(h.requests.length, 1, "suspended new root starts no request");
    await h.respond(0, h.tree("complete", { rootSessionId: oldRoot, nodes: [] }));
    await h.render({ rootId: oldRoot, suspend: false });
    h.equal(h.api.data?.rootSessionId, oldRoot, "current root response survives aborted transition");
    h.equal(h.api.loading, false, "visible request completes its spinner");
    h.equal(h.requests.length, 1, "cancelled transition creates no replacement GET");
    h.equal(h.timers.size, 0, "non-polling root stays non-polling");
  }],
  ["a polling response received during a control cannot discard its later authoritative POST tree", async () => {
    const h = window.h;
    await h.boot(h.tree("running"));
    h.control("interrupt-during-poll", "interrupt");
    const { index } = await h.poll();
    await h.respond(index, h.tree("running", { polledAt: 2 }));
    const generation = h.api.transcriptRefreshGeneration;
    await h.respond(1, { success: true, data: { tree: h.tree("stopped", { polledAt: 3 }) } });
    h.equal(h.api.data.nodes[0].state, "stopped", "POST remains authoritative after an intermediate GET");
    h.equal(h.api.transcriptRefreshGeneration, generation + 1, "authoritative stop finishes transcript refresh");
  }],
  ["a GET begun while POST is pending cannot overwrite the POST that completes before it", async () => {
    const h = window.h;
    await h.boot(h.tree("running"));
    h.control("interrupt-before-poll", "interrupt");
    const { index } = await h.poll();
    h.headers(index);
    await h.tick();
    await h.respond(1, { success: true, data: { tree: h.tree("stopped", { polledAt: 3 }) } });
    const reference = h.api.data;
    const generation = h.api.transcriptRefreshGeneration;
    h.json(index, h.tree("running", { polledAt: 2 }));
    await h.tick();
    h.equal(h.api.data, reference, "GET is fenced at successful control publication");
    h.equal(h.api.transcriptRefreshGeneration, generation, "obsolete in-control GET cannot restart transcript refresh");
  }],
  ["a no-tree control starts a post-control GET instead of joining an older pending poll", async () => {
    const h = window.h;
    await h.boot(h.tree("running"));
    const oldPoll = await h.poll();
    h.control("fresh-fallback", "interrupt");
    await h.respond(2, { success: true, data: { action: "interrupt", childSessionId: "child" } });
    h.equal(h.requests.length, 4, "fallback starts a new GET after the control acknowledgement");
    h.equal(h.api.loading, true, "fresh fallback has foreground loading");
    await h.respond(oldPoll.index, h.tree("running", { polledAt: 2 }));
    h.equal(h.api.loading, true, "obsolete poll cannot finish the fresh fallback spinner");
    h.equal(h.operations.get("fresh-fallback").state, "pending", "control waits for its fresh fallback");
    await h.respond(3, h.tree("stopped", { polledAt: 3 }));
    h.equal(h.api.data.nodes[0].state, "stopped", "fresh fallback adopts post-control state");
    h.equal(h.operations.get("fresh-fallback").state, "fulfilled", "fresh fallback completes control");
  }],
  ...[false, true].map((lateJson) => [
    `GET begun before a newer POST cannot overwrite it (${lateJson ? "delayed JSON" : "delayed headers"})`,
    async (lateJson) => {
      const h = window.h;
      await h.boot();
      const { index } = await h.poll();
      if (lateJson) { h.headers(index); await h.tick(); }
      h.control("new-post");
      const postIndex = h.requests.length - 1;
      await h.respond(postIndex, { success: true, data: { tree: h.tree("running", { polledAt: 20 }) } });
      const newer = h.api.data;
      const gen = h.api.transcriptRefreshGeneration;
      const count = h.commits.length;
      const obsolete = h.tree("failed", { polledAt: 2 });
      if (lateJson) { h.json(index, obsolete); await h.tick(); }
      else await h.respond(index, obsolete);
      h.equal(h.api.data, newer, "old GET cannot replace POST snapshot");
      h.equal(h.api.data.nodes[0].state, "running", "newer POST state remains authoritative");
      h.equal(h.api.transcriptRefreshGeneration, gen, "obsolete GET cannot bump generation");
      h.equal(h.commits.length, count, "obsolete GET causes no consumer commit");
      h.equal(h.api.loading, false, "superseded background GET not loading");
      const next = await h.poll();
      h.equal(h.requests[next.index].method, "GET", "subsequent polling is not stuck");
      await h.respond(next.index, h.tree("complete", { polledAt: 21 }));
      h.equal(h.api.data.nodes[0].state, "complete", "newer subsequent GET can publish");
      h.equal(h.api.transcriptRefreshGeneration, gen + 1, "subsequent terminal transition bumps");
    }, lateJson,
  ]),
];

test("useSubagentTree real React DOM behavior (controlled fetch/interval, committed references)", async (t) => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (error) {
    if (/Executable doesn't exist/.test(String(error))) {
      t.skip("optional browser regression: installed Playwright Chromium is unavailable");
      return;
    }
    throw error;
  }
  t.after(() => browser.close());
  for (const [name, scenario, argument] of scenarios) {
    await t.test(name, async () => {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      try {
        await prepare(page);
        const metrics = await page.evaluate(scenario, argument);
        if (metrics) t.diagnostic(`${name}: ${JSON.stringify(metrics)}`);
        await page.evaluate(() => window.h.unmount());
        assert.deepEqual(errors, [], "no browser runtime errors");
      } finally {
        await page.close();
      }
    });
  }
});
