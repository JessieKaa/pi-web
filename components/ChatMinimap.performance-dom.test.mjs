import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { chromium } from "@playwright/test";
import ts from "typescript";

const require = createRequire(import.meta.url);

// Same blank Chromium / installed React loading as ChatWindow.navigation-dom:
// no app server, bundler, network, reducer, session, or auth.
async function loadModule(page, id, filename, transpile = false) {
  let code = await readFile(filename, "utf8");
  if (transpile) code = ts.transpileModule(code, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
    jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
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

async function setup(t) {
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (error) {
    if (/Executable doesn't exist/.test(String(error))) {
      t.skip("optional browser regression: installed Playwright Chromium is unavailable");
      return null;
    }
    throw error;
  }
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setContent(`<style>
    #root { display:flex; height:600px; }
    #scroll { width:800px; height:600px; overflow:auto; }
    #transcript { height:10000px; padding-top:300px; box-sizing:border-box; }
    [data-owner-user], [data-owner-assistant] { height:100px; }
    .preview { position:absolute; right:40px; height:400px; width:300px; overflow:auto; }
  </style><div id="root"></div>`);
  await page.evaluate(() => { window.testModules = {}; });
  for (const [id, packageName, file] of [
    ["react", "react", "react.development.js"],
    ["react/jsx-runtime", "react", "react-jsx-runtime.development.js"],
    ["scheduler", "scheduler", "scheduler.development.js"],
    ["react-dom", "react-dom", "react-dom.development.js"],
    ["react-dom/client", "react-dom", "react-dom-client.development.js"],
  ]) await loadModule(page, id, join(dirname(require.resolve(packageName)), "cjs", file));
  await loadModule(page, "@/lib/message-display", new URL("../lib/message-display.ts", import.meta.url), true);
  await loadModule(page, "./chat-navigation", new URL("./chat-navigation.ts", import.meta.url), true);
  await loadModule(page, "owner", new URL("./ChatNavigationRefOwner.tsx", import.meta.url), true);
  await page.evaluate(() => {
    window.counts = { historySplits: 0, liveSplits: 0, historyRects: 0, refScans: 0, refVisits: 0 };
    const display = window.testModules["@/lib/message-display"];
    const split = display.splitFinalAssistantBlocks;
    display.splitFinalAssistantBlocks = (message, ...args) => {
      window.counts[message.live ? "liveSplits" : "historySplits"]++;
      return split(message, ...args);
    };
    // Only Markdown/i18n/math/CSS presentation is stubbed. Actual minimap,
    // splitFinalAssistantBlocks, navigation, owner commits and RO are loaded.
    window.testModules["react-markdown"] = { default: ({ children, components }) =>
      window.testModules.react.createElement(
        children.startsWith("# ") ? components.h2 : components.p,
        children.startsWith("# ") ? { node: { properties: { "data-preview-heading-index": 0 } } } : null,
        children) };
    window.testModules["rehype-katex"] = { default() {} };
    window.testModules["@/lib/markdown"] = { markdownPreviewRemarkPlugins: [], normalizeDisplayMath: (text) => text };
    window.testModules["@/hooks/useI18n"] = { useI18n: () => ({ t: (key) => key }) };
    window.testModules["./ChatMinimap.module.css"] = { default: new Proxy({}, { get: (_, key) => String(key) }) };
    const rect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (...args) {
      if (this.closest("#transcript")) window.counts.historyRects++;
      return rect.apply(this, args);
    };
  });
  await loadModule(page, "minimap", new URL("./ChatMinimap.tsx", import.meta.url), true);
  return { page, errors };
}

async function mount(page, revisions) {
  await page.evaluate((revisions) => {
    const React = window.testModules.react;
    const h = React.createElement;
    const { createRoot } = window.testModules["react-dom/client"];
    const { flushSync } = window.testModules["react-dom"];
    const { ChatMinimap } = window.testModules.minimap;
    const { ChatNavigationRefOwner } = window.testModules.owner;
    const { createMessageRefRegistry } = window.testModules["./chat-navigation"];
    let messages = [];
    let entryIds = [];
    let remaining = 200;
    for (let turn = 0; turn < 16; turn++) {
      messages.push({ role: "user", content: `User ${turn}` });
      entryIds.push(`user-${turn}`);
      const count = Math.min(13, remaining);
      for (let i = 0; i < count; i++) {
        messages.push({ role: "assistant", content: Array.from({ length: 200 }, (_, block) =>
          ({ type: "text", text: `${block === 0 ? "# " : ""}Answer ${turn}-${i} block ${block}` })) });
        entryIds.push(`assistant-${turn}-${i}`);
      }
      remaining -= count;
    }
    const elements = [];
    const refs = { current: new Proxy(elements, { get(target, key, receiver) {
      if (key === "map") window.counts.refScans++;
      if (typeof key === "string" && /^\d+$/.test(key)) window.counts.refVisits++;
      return Reflect.get(target, key, receiver);
    } }) };
    const scroll = { current: null };
    const registry = createMessageRefRegistry(refs, { current: null });
    const root = createRoot(document.getElementById("root"));
    let live = { role: "assistant", live: true, content: [{ type: "text", text: "Live 0" }] };
    let windowRevision = 16;
    let plan = {};
    let generation = 0;
    let revealCalls = 0;
    const navigation = [];
    let detached;
    const expectedTop = (entryId, heading = false) => {
      const ordinal = entryIds.indexOf(entryId);
      const owner = elements[ordinal];
      const target = heading ? owner.querySelector(`[data-message-answer-ordinal="${ordinal}"] h2`) : owner;
      return Math.max(0, target.getBoundingClientRect().top - scroll.current.getBoundingClientRect().top
        + scroll.current.scrollTop - scroll.current.clientHeight * 0.3);
    };
    const Transcript = React.memo(function Transcript({ messages, entryIds, windowRevision, generation }) {
      const groups = [];
      let current;
      messages.forEach((message, ordinal) => {
        if (message.role === "user") {
          current = { ordinal, entryId: entryIds[ordinal], assistants: [] };
          groups.push(current);
        } else current.assistants.push(ordinal);
      });
      return h("div", { id: "transcript" }, groups.slice(-windowRevision).map((group) => h("section", { key: group.entryId },
        h(ChatNavigationRefOwner, { key: `user-${generation}`, registry, indices: [group.ordinal] },
          h("div", { "data-owner-user": group.entryId }, messages[group.ordinal].content)),
        h(ChatNavigationRefOwner, { key: `answer-${generation}`, registry, indices: group.assistants },
          h("div", { "data-owner-assistant": group.entryId }, group.assistants.map((ordinal) =>
            h("div", { key: entryIds[ordinal], "data-message-answer-ordinal": ordinal },
              h("h2", null, entryIds[ordinal]))))),
      )));
    });
    const render = () => flushSync(() => root.render(h(React.Fragment, null,
      h("div", { id: "scroll", ref: (element) => { scroll.current = element; } },
        h(Transcript, { messages, entryIds, windowRevision, generation })),
      h(ChatMinimap, { messages, entryIds, streamingMessage: live, scrollContainer: scroll,
        messageRefs: refs, ...(revisions ? { refRevision: plan, windowRevision } : {}),
        onRevealHistory: () => { revealCalls++; windowRevision = messages.length; render(); } }),
    )));
    window.fixture = {
      delta(index) { live = { ...live, content: [{ type: "text", text: `Live ${index}` }] }; render(); },
      replace() { generation++; plan = {}; messages = messages.map((m) => ({ ...m })); entryIds = [...entryIds]; render(); },
      replacePlanOnly() { generation++; plan = {}; render(); },
      prepend() {
        messages = [{ role: "user", content: "Older" }, { role: "assistant", content: [{ type: "text", text: "Older answer" }] }, ...messages];
        entryIds = ["older-user", "older-answer", ...entryIds]; plan = {}; render();
      },
      resize() { document.getElementById("transcript").style.height = "11000px"; },
      hideHistory() { windowRevision = 8; render(); },
      reset() { for (const key in window.counts) window.counts[key] = 0; },
      state() { return { ...window.counts, revealCalls, scrollTop: scroll.current.scrollTop }; },
      sameOwners() { return elements[15] === elements[16] && elements[15]?.isConnected; },
      expectedTop,
      navigation() { return { calls: navigation.length, top: navigation.at(-1)?.top }; },
      detachFirst() {
        const element = elements[0];
        detached = { element, parent: element.parentNode, sibling: element.nextSibling };
        element.remove();
      },
      restoreFirst() {
        detached.parent.insertBefore(detached.element, detached.sibling);
        plan = {};
        // Legacy callers can signal a rehydrated source via transcript identity.
        if (!revisions) messages = [...messages];
        render();
      },
      unmount() { flushSync(() => root.unmount()); },
    };
    render();
    const scrollTo = scroll.current.scrollTo.bind(scroll.current);
    scroll.current.scrollTo = (options) => { navigation.push(options); scrollTo(options); };
  }, revisions);
  // Drain initial passive effects, RO notification and both initial/mounted-map
  // measurements before counting deltas. This test measures work, not latency.
  await page.waitForTimeout(450);
  await page.locator('[data-minimap-node-index="0"]').locator("..").hover();
  await page.waitForTimeout(300);
}

for (const revisions of [true, false]) {
  test(`fixed geometry live deltas avoid historical split/rect/ref scans (${revisions ? "owner revisions" : "legacy props"})`, async (t) => {
    const setupResult = await setup(t);
    if (!setupResult) return;
    const { page, errors } = setupResult;
    await mount(page, revisions);
    const initial = await page.evaluate(() => window.fixture.state());
    assert.equal(initial.historySplits, 200, "200 assistants x 200 blocks are split only once on mount");
    await page.evaluate(() => window.fixture.reset());
    for (let i = 1; i <= 10; i++) {
      await page.evaluate((i) => window.fixture.delta(i), i);
      // Each delta crosses the old 150ms throttle: not a coalescing-only win.
      await page.waitForTimeout(180);
    }
    const delta = await page.evaluate(() => window.fixture.state());
    assert.deepEqual(delta, { historySplits: 0, liveSplits: 10, historyRects: 0, refScans: 0, refVisits: 0,
      revealCalls: 0, scrollTop: 0 });
    assert.match(await page.locator('[data-minimap-preview-index="15"]').textContent(), /Live 10/);
    assert.doesNotMatch(await page.locator('[data-minimap-preview-index="15"]').textContent(), /Live 0\b/);
    t.diagnostic(`200 assistants x 200 blocks / 10 deltas: ${JSON.stringify(delta)}`);

    // A real inner-container resize may read geometry but not re-split history.
    await page.evaluate(() => { window.fixture.reset(); window.fixture.resize(); });
    await page.waitForTimeout(350);
    const resize = await page.evaluate(() => window.fixture.state());
    assert.equal(resize.historySplits, 0);
    assert.ok(resize.historyRects > 0);
    assert.equal(resize.refScans, 0, "RO measurement does not scan all refs");

    await page.evaluate(() => window.fixture.hideHistory());
    await page.waitForTimeout(350);
    await page.evaluate(() => window.fixture.reset());
    // Missing old source reveals unchanged history with a larger visible window.
    await page.locator('[data-minimap-preview-user="0"]').evaluate((el) => el.click());
    await page.waitForTimeout(350);
    const revealed = await page.evaluate(() => window.fixture.state());
    assert.equal(revealed.revealCalls, 1);
    assert.equal(revealed.historySplits, 0);
    assert.equal((await page.evaluate(() => window.fixture.navigation())).top,
      await page.evaluate(() => window.fixture.expectedTop("user-0")),
      "pending navigation retries the revealed source, not a visible ordinal substitute");
    if (revisions) assert.ok(revealed.refScans > 0, "visible window revision scans committed refs");
    assert.equal(await page.evaluate(() => window.fixture.sameOwners()), true, "assistant source ordinals share an owner");

    // Ref/entry identity must still refresh with the same count and same height.
    await page.evaluate(() => { window.fixture.reset(); window.fixture.replace(); });
    await page.waitForTimeout(350);
    const replaced = await page.evaluate(() => window.fixture.state());
    assert.equal(replaced.historySplits, 200);
    assert.ok(replaced.refScans > 0);
    assert.ok(replaced.historyRects > 0);
    await page.locator('[data-minimap-preview-assistant="1-1"]').evaluate((el) => el.click());
    assert.equal((await page.evaluate(() => window.fixture.navigation())).top,
      await page.evaluate(() => window.fixture.expectedTop("assistant-1-1")),
      "assistant jump resolves the replacement shared owner");
    await page.locator('[data-minimap-preview-index="1"] [data-preview-heading-index="0"]').nth(1).evaluate((el) => el.click());
    assert.equal((await page.evaluate(() => window.fixture.navigation())).top,
      await page.evaluate(() => window.fixture.expectedTop("assistant-1-1", true)),
      "heading jump is scoped to its source inside the shared owner");

    if (revisions) {
      await page.evaluate(() => { window.fixture.reset(); window.fixture.replacePlanOnly(); });
      await page.waitForTimeout(350);
      const ownersOnly = await page.evaluate(() => window.fixture.state());
      assert.equal(ownersOnly.historySplits, 0, "owner-only replacement retains description cache");
      assert.ok(ownersOnly.refScans > 0);
      assert.ok(ownersOnly.historyRects > 0, "same-height replacement cannot hide behind geometry equality");
    }

    await page.evaluate(() => window.fixture.prepend());
    await page.waitForTimeout(350);
    assert.match(await page.locator('[data-minimap-preview-index="1"]').textContent(), /User 0/);
    await page.locator('[data-minimap-preview-assistant="1-1"]').evaluate((el) => el.click());
    assert.equal((await page.evaluate(() => window.fixture.navigation())).top,
      await page.evaluate(() => window.fixture.expectedTop("assistant-0-1")),
      "entry ID resolves the new ordinal after prepend");

    const beforeDetach = await page.evaluate(() => { window.fixture.detachFirst(); return window.fixture.navigation().calls; });
    await page.locator('[data-minimap-preview-user="0"]').evaluate((el) => el.click());
    await page.waitForTimeout(350);
    assert.equal((await page.evaluate(() => window.fixture.navigation())).calls, beforeDetach,
      "detached ref is never used for navigation");
    await page.evaluate(() => window.fixture.restoreFirst());
    await page.waitForTimeout(350);
    assert.equal((await page.evaluate(() => window.fixture.navigation())).calls, beforeDetach + 1,
      "pending navigation resumes when the connected target returns");
    assert.equal((await page.evaluate(() => window.fixture.navigation())).top,
      await page.evaluate(() => window.fixture.expectedTop("older-user")));
    await page.evaluate(() => window.fixture.unmount());
    assert.deepEqual(errors, []);
  });
}
