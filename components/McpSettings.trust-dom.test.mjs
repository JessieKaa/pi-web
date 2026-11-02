import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import ts from "typescript";

const require = createRequire(import.meta.url);

// Run the actual component and installed React in a blank browser, following
// ChatWindow.navigation-dom.test.mjs. Only API responses, icons, and i18n are stubbed.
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

test("MCP project creation requires explicit approval for pristine and untrusted projects", async (t) => {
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
  const network = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => {
    network.push(route.request().url());
    return route.abort();
  });
  await page.setContent('<div id="root"></div>');
  await page.evaluate(() => { window.testModules = {}; });
  for (const [id, packageName, file] of [
    ["react", "react", "react.development.js"],
    ["react/jsx-runtime", "react", "react-jsx-runtime.development.js"],
    ["scheduler", "scheduler", "scheduler.development.js"],
    ["react-dom", "react-dom", "react-dom.development.js"],
    ["react-dom/client", "react-dom", "react-dom-client.development.js"],
  ]) await loadModule(page, id, join(dirname(require.resolve(packageName)), "cjs", file));
  await page.evaluate(() => {
    const translate = (key) => key;
    window.testModules["@/hooks/useI18n"] = { useI18n: () => ({ t: translate }) };
    window.testModules["lucide-react"] = { Server: () => null };
  });
  await loadModule(page, "mcp", new URL("./McpSettings.tsx", import.meta.url), true);
  await page.evaluate(() => {
    const React = window.testModules.react;
    const { createRoot } = window.testModules["react-dom/client"];
    const { flushSync } = window.testModules["react-dom"];
    const { McpSettings } = window.testModules.mcp;
    let root;
    window.fixture = { posts: [], reloaded: 0 };
    window.fetch = async (url, options = {}) => {
      if (!options.method && url.startsWith("/api/mcp?cwd=")) {
        return { ok: true, json: async () => window.fixture.payload };
      }
      if (options.method === "POST" && url === "/api/mcp") {
        const body = JSON.parse(options.body);
        window.fixture.posts.push(body);
        return { ok: true, json: async () => ({
          trusted: true, requiresTrust: true, errors: [], servers: [{
            name: body.name, scope: body.scope, enabled: false, exposure: "codemode",
            transport: "must-never-execute", editable: true,
          }],
        }) };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    window.fixture.render = (cwd) => flushSync(() => root.render(React.createElement(McpSettings, {
      cwd, onReloaded: () => { window.fixture.reloaded++; },
    })));
    window.fixture.mount = (payload) => {
      if (root) flushSync(() => root.unmount());
      window.fixture.payload = { ...payload, servers: [], errors: [] };
      window.fixture.posts = [];
      window.fixture.reloaded = 0;
      root = createRoot(document.getElementById("root"));
      window.fixture.render("/sandbox/project");
    };
  });

  for (const scenario of [
    { label: "pristine project", requiresTrust: false, trusted: true, scope: "project", approval: true },
    { label: "untrusted project", requiresTrust: true, trusted: false, scope: "project", approval: true },
    { label: "already trusted project", requiresTrust: true, trusted: true, scope: "project", approval: false },
    { label: "global server in pristine cwd", requiresTrust: false, trusted: true, scope: "global", approval: false },
    { label: "switching to global does not submit project approval", requiresTrust: false, trusted: true, scope: "project", approval: true, switchToGlobal: true },
  ]) {
    await t.test(scenario.label, async () => {
      await page.evaluate(({ requiresTrust, trusted }) => window.fixture.mount({ requiresTrust, trusted }), scenario);
      await page.locator("#mcp-name").fill("fixture-server");
      await page.locator("textarea").fill('{"command":"must-never-execute","enabled":false}');
      await page.getByRole("combobox", { name: "mcp.scope", exact: true }).selectOption(scenario.scope);
      const approval = page.getByRole("checkbox", { name: "mcp.trust", exact: true });
      const add = page.getByRole("button", { name: "mcp.add", exact: true });
      await expect(approval).toHaveCount(scenario.approval ? 1 : 0);
      if (scenario.approval) {
        await expect(approval).not.toBeChecked();
        await expect(add).toBeDisabled();
        await add.evaluate((button) => button.click());
        assert.deepEqual(await page.evaluate(() => window.fixture.posts), []);
        await approval.check();
        await expect(add).toBeEnabled();
        await approval.uncheck();
        await expect(add).toBeDisabled();
        await approval.check();
      }
      if (scenario.switchToGlobal) {
        await page.getByRole("combobox", { name: "mcp.scope", exact: true }).selectOption("global");
        await expect(approval).toHaveCount(0);
      }
      await expect(add).toBeEnabled();
      await add.click();
      await expect(page.locator("#mcp-name")).toHaveValue("");
      assert.deepEqual(await page.evaluate(() => window.fixture.posts), [{
        cwd: "/sandbox/project", action: "add", name: "fixture-server",
        paste: '{"command":"must-never-execute","enabled":false}',
        scope: scenario.switchToGlobal ? "global" : scenario.scope,
        exposure: "codemode", trust: scenario.approval && !scenario.switchToGlobal,
      }]);
      assert.equal(await page.evaluate(() => window.fixture.reloaded), 1);
      await expect(approval).toHaveCount(0);
      await expect(page.getByText("fixture-server", { exact: true })).toBeVisible();
    });
  }
  await t.test("approval belongs to the selected cwd", async () => {
    await page.evaluate(() => window.fixture.mount({ requiresTrust: false, trusted: true }));
    await page.locator("#mcp-name").fill("another-server");
    await page.locator("textarea").fill("must-never-execute");
    await page.getByRole("combobox", { name: "mcp.scope", exact: true }).selectOption("project");
    const approval = page.getByRole("checkbox", { name: "mcp.trust", exact: true });
    const add = page.getByRole("button", { name: "mcp.add", exact: true });
    await approval.check();
    await expect(add).toBeEnabled();
    await page.evaluate(() => window.fixture.render("/sandbox/other-project"));
    await expect(approval).not.toBeChecked();
    await expect(add).toBeDisabled();
    assert.deepEqual(await page.evaluate(() => window.fixture.posts), []);
    await approval.check();
    await add.click();
    await expect(page.locator("#mcp-name")).toHaveValue("");
    assert.deepEqual(await page.evaluate(() => window.fixture.posts.map(({ cwd, trust }) => ({ cwd, trust }))), [
      { cwd: "/sandbox/other-project", trust: true },
    ]);
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(network, [], "all API calls must use the in-page fixture");
});
