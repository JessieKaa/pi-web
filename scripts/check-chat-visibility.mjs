// Browser regression/performance probe against the dev server. Every API request
// is intercepted with synthetic data; no real session or agent is touched.
// Usage: npm run dev (another terminal), then node scripts/check-chat-visibility.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright";

const baseUrl = process.env.PI_WEB_TEST_URL ?? "http://127.0.0.1:30141";
const sessionId = "00000000-0000-4000-8000-000000000001";
const text = (text) => ({ type: "text", text });
const thinking = (thinking) => ({ type: "thinking", thinking });
const tool = (id) => ({ type: "toolCall", toolCallId: id, toolName: "read", input: { path: `${id}.ts` } });
const user = (content) => ({ role: "user", content, timestamp: 1000 });
const assistant = (content, extra = {}) => ({ role: "assistant", provider: "test", model: "fixture-model", content, timestamp: 2000, ...extra });
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
const browser = await chromium.launch({ headless: true });

async function fixture(messages) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  const requestedPaths = [];
  const consoleErrors = [];
  const detailRequests = [];
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem("pi-locale", "en");
    localStorage.setItem("pi-thinking-expanded", "false");
    window.__chatProbe = { longTasks: [], shifts: [] };
    try {
      new PerformanceObserver((list) => {
        window.__chatProbe.longTasks.push(...list.getEntries().map((entry) => ({ start: entry.startTime, duration: entry.duration })));
      }).observe({ type: "longtask", buffered: true });
      new PerformanceObserver((list) => {
        window.__chatProbe.shifts.push(...list.getEntries().filter((entry) => !entry.hadRecentInput).map((entry) => entry.value));
      }).observe({ type: "layout-shift", buffered: true });
    } catch { /* Older browsers may not expose these observers. */ }
  });
  const entryIds = messages.map((_, index) => `fixture-entry-${index}`);
  const info = { id: sessionId, path: "/tmp/pi-web-visibility-fixture.jsonl", cwd: "/tmp/pi-web-visibility-fixture", projectRoot: "/tmp/pi-web-visibility-fixture", name: "Visibility fixture", created: "2026-01-01T00:00:00Z", modified: "2026-01-01T00:00:00Z", messageCount: messages.length, firstMessage: "Visibility fixture" };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    requestedPaths.push(path);
    if (path.endsWith("/events")) {
      await route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" });
      return;
    }
    let body = {};
    if (path === "/api/sessions") body = { sessions: [info], runningSessionIds: [] };
    else if (path === `/api/sessions/${sessionId}`) body = { sessionId, filePath: info.path, info, leafId: entryIds.at(-1), tree: [], totalActiveMs: 0, hasMore: false, headAnchored: true, historyMode: "transcript", context: { messages, entryIds, model: { provider: "test", modelId: "fixture-model" }, thinkingLevel: "off" } };
    else if (path === `/api/sessions/${sessionId}/state`) body = { running: false };
    else if (path.includes("/entries/")) {
      detailRequests.push(path);
      body = { thinking: "Deferred fixture reasoning", result: { role: "toolResult", toolCallId: "fixture", content: [text("Deferred result")] } };
    } else if (path === "/api/projects") body = { projects: [] };
    else if (path === "/api/project-trust") body = { trusted: true, status: "trusted", requiresTrust: false };
    else if (path === "/api/models") body = { models: {}, modelList: [], defaultModel: null };
    else if (path === "/api/agent/running") body = { sessionIds: [], runningSessionIds: [] };
    else if (path.endsWith("/subagents")) body = { rootSessionId: sessionId, nodes: [], rpcAvailable: false };
    else if (path.startsWith("/api/agent/")) body = { state: { isStreaming: false, isCompacting: false, cwd: info.cwd }, running: false };
    else if (path === "/api/worktrees") body = { worktrees: [], projectRoot: info.cwd, currentWorktreePath: info.cwd };
    else if (path === "/api/home") body = { home: "/tmp" };
    else if (path.includes("providers")) body = { providers: [] };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto(`${baseUrl}/?session=${sessionId}`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-message-role="assistant"]', { timeout: 15000 }).catch(async (error) => {
    const showError = page.getByRole("button", { name: "Show Error", exact: true });
    if (await showError.count()) await showError.click();
    console.error(JSON.stringify({ pageErrors, requestedPaths, consoleErrors, body: (await page.locator("body").innerText()).slice(0, 2000) }));
    throw error;
  });
  await page.waitForTimeout(300);
  return { page, context, pageErrors, detailRequests };
}

try {
  const blocks = [
    { type: "thinking", thinking: "", deferred: true },
    text("Visibility marker before"), tool("first"), text("Visibility marker middle"),
    { type: "image", source: { type: "url", url: png } },
    tool("second"), text("# Visibility final heading\n\nVisibility marker final"), thinking("Tail reasoning marker"),
  ];
  const basic = await fixture([user("Inspect visibility"), assistant(blocks)]);
  for (const marker of ["Visibility marker before", "Visibility marker middle", "Visibility marker final"]) {
    assert.equal(await basic.page.getByText(marker, { exact: true }).count(), 1);
    assert(await basic.page.getByText(marker, { exact: true }).isVisible());
  }
  assert.equal(await basic.page.locator(".chat-process-summary").count(), 2);
  assert.equal(await basic.page.locator('.chat-process-summary[aria-expanded="false"]').count(), 2);
  assert.equal(await basic.page.locator(`img[src="${png}"]`).count(), 1);
  assert.equal(basic.detailRequests.length, 0);
  assert.equal(await basic.page.getByText("Tail reasoning marker", { exact: true }).count(), 0);
  const before = basic.page.getByText("Visibility marker before", { exact: true });
  await before.evaluate((node) => { node.dataset.visibilityIdentity = "original"; });
  await basic.page.locator(".chat-process-summary").first().click();
  assert.equal(await before.getAttribute("data-visibility-identity"), "original");
  assert(await basic.page.getByText("Visibility marker middle", { exact: true }).isVisible());
  assert.deepEqual(basic.pageErrors, []);
  console.log("PASS basic: pre-tool/inter-tool/final narrative, image, default folding, lazy requests, stable narrative DOM");
  await basic.context.close();

  const many = Array.from({ length: 20 }, (_, index) => [tool(`old-${index}`), text(`Old progress ${index}`)]).flat();
  const navigation = await fixture([user("Old prompt to reveal"), assistant(many), user("Current prompt"), assistant([text("Current answer")])]);
  assert.equal(await navigation.page.getByText("Old prompt to reveal", { exact: true }).count(), 0);
  const node = navigation.page.locator('[data-minimap-node-index="0"]');
  await node.waitFor({ state: "visible" });
  // Rail nodes intentionally use pointer-events:none; the parent handles hover.
  await node.hover({ force: true });
  const reveal = navigation.page.locator('[data-minimap-preview-user="0"]');
  await reveal.waitFor({ state: "visible" });
  await reveal.click();
  await navigation.page.locator(".chat-user-row").getByText("Old prompt to reveal", { exact: true }).waitFor({ state: "attached" });
  assert.deepEqual(navigation.pageErrors, []);
  console.log("PASS navigation: a four-source-message, 43-item transcript reveals the oldest user through minimap");
  await navigation.context.close();

  for (const count of [500, 1000]) {
    const content = Array.from({ length: count }, (_, index) => index % 2 ? tool(`stress-${index}`) : text(`Stress narrative ${index}`));
    const stress = await fixture([user("Stress prompt"), assistant(content)]);
    const metrics = await stress.page.evaluate(() => ({
      markdownBodies: document.querySelectorAll('[data-message-role="assistant"] .markdown-body').length,
      assistantViews: document.querySelectorAll('[data-message-role="assistant"]').length,
      processSummaries: document.querySelectorAll(".chat-process-summary").length,
      domNodes: document.querySelectorAll("*").length,
      longTasks: window.__chatProbe.longTasks,
      layoutShift: window.__chatProbe.shifts.reduce((sum, value) => sum + value, 0),
    }));
    assert.equal(metrics.assistantViews, count / 2);
    assert.equal(metrics.processSummaries, count / 2);
    assert.equal(stress.detailRequests.length, 0);
    assert.deepEqual(stress.pageErrors, []);
    console.log(JSON.stringify({ kind: "browser-dev-stress", blocks: count, ...metrics }));
    await stress.context.close();
  }
} finally {
  await browser.close();
}
