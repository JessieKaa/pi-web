import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { chromium } from "@playwright/test";
import ts from "typescript";

const require = createRequire(import.meta.url);

// Real React and the complete hook, with controlled API responses and transport.
// Blank Chromium cannot access an app server, real sessions, or user settings.
async function loadModule(page, id, filename, transpile = false) {
  let code = await readFile(filename, "utf8");
  if (transpile) code = ts.transpileModule(code, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
  } }).outputText;
  await page.evaluate(({ id, code }) => {
    const module = { exports: {} };
    new Function("require", "module", "exports", "process", code)(
      (name) => {
        if (!(name in window.testModules)) throw new Error(`Unknown test module: ${name}`);
        return window.testModules[name];
      }, module, module.exports, { env: { NODE_ENV: "development" } },
    );
    window.testModules[id] = module.exports;
    if (id.startsWith("@/lib/")) window.testModules[`./${id.slice(6)}`] = module.exports;
  }, { id, code });
}

async function prepare(page) {
  await page.route("**/*", (route) => route.abort());
  await page.setContent('<div id="root"></div>');
  await page.evaluate(() => { window.testModules = {}; });
  for (const [id, packageName, file] of [
    ["react", "react", "react.development.js"],
    ["scheduler", "scheduler", "scheduler.development.js"],
    ["react-dom", "react-dom", "react-dom.development.js"],
    ["react-dom/client", "react-dom", "react-dom-client.development.js"],
  ]) await loadModule(page, id, join(dirname(require.resolve(packageName)), "cjs", file));
  for (const name of [
    "image-attachments", "draft-store", "tool-presets", "tool-preset-preference",
    "message-display", "chat-segment-boundary", "session-window", "normalize",
    "streaming-message", "browser-notifications", "agent-client", "auto-compact",
    "conversation-context", "prompt-recovery", "tool-execution-progress",
    "chat-lazy-load", "thinking-level", "text-delta-batcher", "session-liveness",
  ]) await loadModule(page, `@/lib/${name}`, new URL(`../lib/${name}.ts`, import.meta.url), true);
  await page.evaluate(() => {
    window.testModules["@/lib/agent-event-connection"] = {
      AgentEventConnection: class {
        ensureConnected() { return Promise.resolve(); }
        maintain() {}
        close() {}
      },
    };
  });
  await loadModule(page, "hook", new URL("./useAgentSession.ts", import.meta.url), true);
  await page.evaluate(() => {
    const React = window.testModules.react;
    const { flushSync } = window.testModules["react-dom"];
    const { createRoot } = window.testModules["react-dom/client"];
    const { useAgentSession } = window.testModules.hook;
    const requests = [], commands = [], commits = [], intervals = new Map(), delays = new Map();
    const nativeSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = (callback, ms, ...args) => {
      if (ms !== 800 && ms !== 600) return nativeSetTimeout(callback, ms, ...args);
      const id = -(delays.size + 1);
      delays.set(id, { callback, ms });
      return id;
    };
    let nextTimer = 0, api, changeLeaf, notifications = 0;
    const session = (id) => ({ id, cwd: "/test", path: `/${id}.jsonl`, messageCount: 1,
      created: "2026-01-01", modified: "2026-01-01", firstMessage: id });
    let props = { session: session("A"), sessionRunning: false, newSessionCwd: null,
      newSessionDraftKey: null, onAgentEnd: () => notifications++,
      onBranchDataChange: (_tree, _leaf, change) => { changeLeaf = change; } };
    const deferred = () => {
      let resolve, reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      return { promise, resolve, reject };
    };
    window.setInterval = (callback, ms) => {
      const id = ++nextTimer;
      intervals.set(id, { callback, ms });
      return id;
    };
    window.clearInterval = (id) => intervals.delete(id);
    window.fetch = (url, options = {}) => {
      const parsed = new URL(url, "http://test.invalid");
      if (parsed.pathname === "/api/models") return Promise.resolve({ ok: true,
        json: async () => ({ models: {}, modelList: [] }) });
      if (parsed.pathname.endsWith("/state")) return Promise.resolve({ ok: true,
        json: async () => ({ running: false }) });
      if (options.method === "POST") {
        const command = JSON.parse(options.body);
        commands.push(command);
        const data = command.type === "navigate_tree" ? { thinkingLevel: "low", model: null }
          : command.type === "set_thinking_level" ? { level: command.level }
            : { promptGeneration: 1 };
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data }) });
      }
      const response = deferred(), body = deferred();
      requests.push({ url: parsed, response, body });
      return response.promise;
    };
    function Consumer(input) {
      const value = useAgentSession(input);
      React.useLayoutEffect(() => {
        api = value;
        commits.push({ loading: value.loading, messages: value.messages, error: value.error });
      });
      return React.createElement("main", { "data-loading": value.loading },
        value.messages.map((message, index) => React.createElement("span", { key: index },
          typeof message.content === "string" ? message.content : JSON.stringify(message.content))));
    }
    const root = createRoot(document.getElementById("root"));
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const equal = (actual, expected, message) => check(Object.is(actual, expected),
      `${message}: expected ${String(expected)}, got ${String(actual)}`);
    const tick = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync(() => {});
    };
    const render = async (updates = {}) => {
      props = { ...props, ...updates };
      flushSync(() => root.render(React.createElement(Consumer, props)));
      await tick();
    };
    const headers = (request, status = 200) => request.response.resolve({ status,
      ok: status >= 200 && status < 300, json: () => request.body.promise });
    const respond = async (request, body, status = 200) => {
      headers(request, status);
      request.body.resolve(structuredClone(body));
      await tick();
    };
    const message = (text) => ({ role: "user", content: text, timestamp: 1 });
    const transcript = (id, leaf = `${id}-leaf`, texts = [id], ids = texts.map((_, i) => `${id}-${i}`), extra = {}) => ({
      sessionId: id, filePath: `/${id}.jsonl`, tree: [], totalActiveMs: 0, leafId: leaf,
      context: { messages: texts.map(message), entryIds: ids, model: null, thinkingLevel: "low" },
      hasMore: false, headAnchored: true, ...extra,
    });
    const historyRequests = () => requests.filter((r) => r.url.pathname.startsWith("/api/sessions/"));
    const latestHistory = () => historyRequests().at(-1);
    const event = async (value) => {
      flushSync(() => api.handleAgentEventRef.current(value));
      await tick();
    };
    window.h = {
      get api() { return api; }, get changeLeaf() { return changeLeaf; },
      get notifications() { return notifications; },
      requests, commands, commits, intervals, check, equal, tick, render, headers, respond,
      session, transcript, historyRequests, latestHistory, event,
      releaseDelay: async (ms) => {
        const entry = [...delays].find(([, timer]) => timer.ms === ms);
        check(entry, `missing ${ms}ms prompt delay`);
        delays.delete(entry[0]);
        entry[1].callback();
        await tick();
      },
      boot: async (data = transcript("A")) => { await render(); await respond(latestHistory(), data); },
      foreground: async () => { window.dispatchEvent(new Event("online")); await tick(); },
      unmount: () => flushSync(() => root.unmount()),
    };
  });
}

const scenarios = [
  ["a superseding idle refresh owns loading and excludes retained cross-session history", async () => {
    const h = window.h;
    await h.boot();
    await h.render({ session: h.session("B") });
    const initial = h.latestHistory();
    h.equal(h.api.loading, true, "switch shows the loading veil");
    h.equal(document.querySelector("main").textContent, "A", "old transcript remains visible behind veil");
    await h.foreground();
    const refresh = h.latestHistory();
    h.check(refresh !== initial, "foreground starts a superseding fetch");
    h.equal(refresh.url.searchParams.get("history"), "transcript", "uses raw transcript entries");
    h.equal(refresh.url.searchParams.get("limit"), "80", "keeps the 80-entry window");
    await h.respond(refresh, h.transcript("B", "B-leaf", ["B"], ["b"], { headAnchored: false }));
    h.equal(h.api.loading, false, "successful refresh releases the inherited veil");
    h.equal(h.api.messages.length, 1, "old session is excluded from the merge");
    h.equal(document.querySelector("main").textContent, "B", "only selected transcript is rendered");
    h.equal(h.api.data.headAnchored, false, "replacement retains the actual head anchor");
    await h.respond(initial, h.transcript("B", "stale", ["STALE"], ["stale"]));
    h.equal(h.api.activeLeafId, "B-leaf", "superseded initial result stays fenced");
    h.equal(h.api.messages[0].content, "B", "late initial result leaves current messages intact");
  }],
  ["superseding 404 and fetch failures release loading; stale failures cannot affect a newer load", async () => {
    const h = window.h;
    await h.boot();
    for (const status of [404, 500]) {
      await h.render({ session: h.session(`B-${status}`) });
      const initial = h.latestHistory();
      await h.foreground();
      await h.respond(h.latestHistory(), {}, status);
      h.equal(h.api.loading, false, "latest unsuccessful refresh releases the veil");
      if (status === 404) {
        h.equal(h.api.messages.length, 0, "missing selected session clears retained history");
        h.equal(h.api.data, null, "missing selected session clears metadata");
      } else h.check(h.api.error.includes("500"), "current fetch error is surfaced");
      const error = h.api.error;
      await h.respond(initial, h.transcript(`B-${status}`));
      h.equal(h.api.error, error, "superseded success cannot clear the current error");
    }
    await h.render({ session: h.session("C") });
    const old = h.latestHistory();
    await h.render({ session: h.session("D") });
    const current = h.latestHistory();
    const error = h.api.error;
    old.response.reject(new Error("stale network failure"));
    await h.tick();
    h.equal(h.api.loading, true, "old session failure cannot dismiss current loading");
    h.equal(h.api.error, error, "old session failure cannot replace current error");
    await h.respond(current, h.transcript("D"));
    h.equal(h.api.loading, false, "selected session finishes loading");
    h.equal(h.api.error, null, "selected success clears the error");
  }],
  ["cold leaf survives foreground sync and next prompt; settlement follows the persisted current leaf", async () => {
    const h = window.h;
    await h.boot(h.transcript("A", "branch-B"));
    const selection = h.changeLeaf("branch-A");
    await h.tick();
    await h.respond(h.latestHistory(), h.transcript("A", "branch-A", ["BRANCH A"], ["a"]));
    await selection;
    await h.foreground();
    const refresh = h.latestHistory();
    h.equal(refresh.url.searchParams.get("leafId"), "branch-A", "idle refresh pins the selected cold leaf");
    await h.respond(refresh, h.transcript("A", "branch-A", ["BRANCH A"], ["a"]));
    h.equal(h.api.activeLeafId, "branch-A", "selected leaf remains visible");
    await h.api.handleSend("continue A");
    await h.tick();
    h.equal(h.commands[0].type, "navigate_tree", "send first activates the cold branch");
    h.equal(h.commands[0].targetId, "branch-A", "activation agrees with displayed leaf");
    h.equal(h.commands[1].type, "prompt", "prompt follows branch activation");
    await h.event({ type: "agent_start" });
    const answer = { role: "assistant", content: [{ type: "text", text: "answer A" }], timestamp: 2 };
    await h.event({ type: "message_start", message: answer });
    await h.event({ type: "agent_settled", promptGeneration: 1 });
    await h.event({ type: "prompt_done", promptGeneration: 1 });
    const settlement = h.latestHistory();
    h.equal(settlement.url.searchParams.has("leafId"), false, "actual settlement follows the current persisted leaf");
    h.equal(h.api.agentRunning, true, "stage stays active until history arrives");
    h.check(h.api.streamState.streamingMessage, "live assistant survives pending reload");
    const data = h.transcript("A", "branch-A-next", ["BRANCH A", "continue A"], ["a", "u"]);
    data.context.messages.push(answer);
    data.context.entryIds.push("answer");
    await h.respond(settlement, data);
    h.equal(h.api.activeLeafId, "branch-A-next", "settlement adopts the new leaf");
    h.equal(h.api.agentRunning, false, "persisted reload completes the stage");
    h.equal(h.api.streamState.streamingMessage, null, "live stream clears after persisted reload");
    h.equal(h.notifications, 1, "prompt completion notifies once");
  }],
  ["stale older-page conflicts cannot clear a different session or a newly selected branch sharing its head", async () => {
    const h = window.h;
    await h.boot(h.transcript("A", "a", ["common", "A"], ["shared", "a"], { hasMore: true }));
    let pending = h.api.loadOlderHistory();
    let older = h.latestHistory();
    await h.render({ session: h.session("B") });
    await h.respond(h.latestHistory(), h.transcript("B", "b", ["B"], ["b"], { hasMore: true }));
    let count = h.historyRequests().length;
    await h.respond(older, {}, 409);
    await pending;
    h.equal(h.api.messages[0].content, "B", "old session conflict preserves selected messages");
    h.equal(h.historyRequests().length, count, "old conflict starts no obsolete reload");
    pending = h.api.loadOlderHistory();
    older = h.latestHistory();
    const selection = h.changeLeaf("new-branch");
    await h.tick();
    await h.respond(h.latestHistory(), h.transcript("B", "new-branch", ["NEW BRANCH"], ["b"]));
    await selection;
    count = h.historyRequests().length;
    await h.respond(older, {}, 409);
    await pending;
    h.equal(h.api.messages[0].content, "NEW BRANCH", "same-cursor branch conflict stays fenced");
    h.equal(h.historyRequests().length, count, "superseded branch starts no reload");
    h.equal(h.api.loadingOlderHistory, false, "older paging spinner settles");
  }],
  ["current older-page conflicts still rebuild the selected path", async () => {
    const h = window.h;
    await h.boot(h.transcript("A", "selected", ["A"], ["a"], { hasMore: true }));
    const pending = h.api.loadOlderHistory();
    await h.respond(h.latestHistory(), {}, 409);
    await pending;
    const reload = h.latestHistory();
    h.equal(reload.url.searchParams.get("leafId"), "selected", "valid conflict rebuilds the selected branch");
    h.equal(h.api.messages.length, 0, "rewritten rows are cleared");
    await h.respond(reload, h.transcript("A", "selected", ["REBUILT"], ["new"], { headAnchored: false }));
    h.equal(h.api.messages[0].content, "REBUILT", "current conflict recovers history");
    h.equal(h.api.data.headAnchored, false, "rebuilt head retains its anchor metadata");
  }],
  ["pagination anchors and explicit session thinking survive a foreground refresh", async () => {
    const h = window.h;
    await h.boot(h.transcript("A", "leaf", ["tail"], ["tail"], { hasMore: true, headAnchored: false }));
    const pending = h.api.loadOlderHistory();
    await h.respond(h.latestHistory(), h.transcript("A", "leaf", ["older"], ["older"], { headAnchored: true }));
    await pending;
    await h.api.handleThinkingLevelChange("medium");
    await h.tick();
    await h.foreground();
    await h.respond(h.latestHistory(), h.transcript("A", "leaf", ["tail"], ["tail"], { hasMore: true, headAnchored: false }));
    h.equal(h.api.messages.length, 2, "refresh retains loaded older pages");
    h.equal(h.api.entryIds[0], "older", "merged head remains the older page");
    h.equal(h.api.data.headAnchored, true, "anchor belongs to the actual merged head");
    h.equal(h.api.thinkingLevel, "medium", "persisted fallback cannot revert explicit session thinking");
    h.equal(h.commands.at(-1).type, "set_thinking_level", "thinking change uses a session command");
  }],
  ["idle recovery cannot settle a newer extension stage started during its persisted reload", async () => {
    const h = window.h;
    await h.boot();
    await h.event({ type: "agent_start" });
    await h.foreground();
    await h.respond(h.requests.at(-1), { running: false });
    const reload = h.latestHistory();
    await h.event({ type: "agent_start" });
    const answer = { role: "assistant", content: [{ type: "text", text: "NEW EXTENSION" }], timestamp: 2 };
    await h.event({ type: "message_start", message: answer });
    await h.respond(reload, h.transcript("A"));
    h.equal(h.api.agentRunning, true, "older recovery leaves new stage active");
    h.check(h.api.streamState.streamingMessage, "older recovery retains new assistant stream");
    h.equal(h.notifications, 0, "older recovery emits no completion notification");
    await h.event({ type: "agent_settled" });
    const data = h.transcript("A", "new-extension");
    data.context.messages.push(answer);
    data.context.entryIds.push("extension");
    await h.respond(h.latestHistory(), data);
    h.equal(h.api.agentRunning, false, "new stage's own settlement completes normally");
    h.equal(h.notifications, 1, "new stage owns its completion notification");
  }],
  ["slash-command polling rejects an idle snapshot predating an extension stage", async () => {
    const h = window.h;
    await h.boot();
    await h.api.handleSend("/test-command");
    await h.tick();
    await h.releaseDelay(800);
    const idle = h.requests.at(-1);
    await h.event({ type: "agent_start" });
    const count = h.historyRequests().length;
    await h.respond(idle, { running: false });
    h.equal(h.historyRequests().length, count, "stale slash-command poll cannot trigger recovery");
    h.check(h.requests.at(-1) !== idle, "watcher retries state for the new stage");
    h.equal(h.api.agentRunning, true, "extension stage remains active");
    h.equal(h.notifications, 0, "stale poll cannot notify completion");
  }],
  ["an idle state response predating a new extension stage cannot start recovery", async () => {
    const h = window.h;
    await h.boot();
    await h.event({ type: "agent_start" });
    await h.foreground();
    const idle = h.requests.at(-1);
    await h.event({ type: "agent_start" });
    const count = h.historyRequests().length;
    await h.respond(idle, { running: false });
    h.equal(h.historyRequests().length, count, "stale idle state cannot trigger persisted recovery");
    h.equal(h.api.agentRunning, true, "new extension stage remains active");
    h.equal(h.notifications, 0, "stale idle state cannot notify completion");
  }],
];

test("useAgentSession real React DOM fetch and lifecycle races", async (t) => {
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
  for (const [name, scenario] of scenarios) await t.test(name, async () => {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await prepare(page);
      await page.evaluate(scenario);
      await page.evaluate(() => window.h.unmount());
      assert.deepEqual(errors, [], "no browser runtime errors");
    } finally {
      await page.close();
    }
  });
});
