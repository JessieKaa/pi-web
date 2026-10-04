import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { chromium } from "@playwright/test";
import ts from "typescript";

const require = createRequire(import.meta.url);

// No application server, bundler, network, session, or auth is involved. Load
// the installed React CJS runtime into a blank browser page for real ref commits.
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

test("React DOM owner commits handle shared ordinals, prepend, replacement, and parent/key migration", async (t) => {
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
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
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
  await loadModule(page, "navigation", new URL("./chat-navigation.ts", import.meta.url), true);
  await loadModule(page, "owner", new URL("./ChatNavigationRefOwner.tsx", import.meta.url), true);
  const results = await page.evaluate(() => {
    const React = window.testModules.react;
    const { createRoot } = window.testModules["react-dom/client"];
    const { flushSync } = window.testModules["react-dom"];
    const { createMessageRefRegistry } = window.testModules.navigation;
    const { ChatNavigationRefOwner } = window.testModules.owner;
    const refs = { current: [] };
    const lastUser = { current: null };
    const registry = createMessageRefRegistry(refs, lastUser);
    const register = registry.register;
    let registrations = 0;
    registry.register = (...args) => { registrations++; return register(...args); };
    const root = createRoot(document.getElementById("root"));
    const render = (indices, key = "answer-0", parent = "section", anchor = true) => {
      flushSync(() => root.render(React.createElement(parent, { key: parent },
        React.createElement(ChatNavigationRefOwner, { key, registry, indices, isLastUser: anchor }, "answer"))));
    };
    render([0, 1]);
    const first = refs.current[0];
    const shared = refs.current[1] === first && first.isConnected && lastUser.current === first;
    render([0, 1]);
    const stable = registrations === 1 && refs.current[0] === first;
    render([2, 3]);
    const prepend = refs.current[0] === null && refs.current[1] === null
      && refs.current[2] === first && refs.current[3] === first && lastUser.current === first;
    render([2, 3], "visible-0");
    const replacement = refs.current[2];
    const replaced = replacement !== first && !first.isConnected && replacement.isConnected
      && refs.current[3] === replacement && lastUser.current === replacement;
    render([2, 3], "visible-0", "article");
    const migrated = refs.current[2];
    const parentMoved = migrated !== replacement && !replacement.isConnected
      && migrated.parentElement.tagName === "ARTICLE" && refs.current[3] === migrated;
    render([], "visible-0", "article", false);
    const noRefStable = document.querySelector("article > div") === migrated
      && refs.current[2] === null && refs.current[3] === null && lastUser.current === null;
    flushSync(() => root.unmount());
    return { shared, stable, prepend, replaced, parentMoved, noRefStable, unmounted: !migrated.isConnected };
  });
  assert.deepEqual(results, {
    shared: true, stable: true, prepend: true, replaced: true,
    parentMoved: true, noRefStable: true, unmounted: true,
  });
  assert.deepEqual(errors, []);
});
