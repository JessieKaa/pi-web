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
  // Synthetic EventSource drives the real client event reducer without a server agent.
  await page.addInitScript((id) => {
    const NativeEventSource = window.EventSource;
    const sources = [];
    window.EventSource = class extends EventTarget {
      constructor(url, options) {
        super();
        if (!String(url).includes(`/api/agent/${id}/events`)) return new NativeEventSource(url, options);
        this.readyState = 1;
        sources.push(this);
        setTimeout(() => this.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "connected", sessionId: id, runtime: "live", isStreaming: false }) })), 0);
      }
      close() { this.readyState = 2; }
    };
    window.__emitFixtureEvent = (event) => {
      for (const source of sources) if (source.readyState === 1) source.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }));
    };
  }, sessionId);
  const info = { id: sessionId, path: "/tmp/pi-web-visibility-fixture.jsonl", cwd: "/tmp/pi-web-visibility-fixture", projectRoot: "/tmp/pi-web-visibility-fixture", name: "Visibility fixture", created: "2026-01-01T00:00:00Z", modified: "2026-01-01T00:00:00Z", messageCount: messages.length, firstMessage: "Visibility fixture" };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    requestedPaths.push(path);
    const entryIds = messages.map((_, index) => `fixture-entry-${index}`);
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

async function probeStreaming(fixture, messages) {
  const detailRequestCount = fixture.detailRequests.length;
  const live = assistant([text("Live narrative marker"), tool("live-call")]);
  await fixture.page.evaluate((message) => {
    window.__emitFixtureEvent({ type: "agent_start" });
    window.__emitFixtureEvent({ type: "message_start", message });
  }, live);
  await fixture.page.getByText("Live narrative marker", { exact: true }).waitFor({ state: "visible" });
  await fixture.page.waitForTimeout(100);
  const result = await fixture.page.evaluate(async () => {
    let historicalMutations = 0;
    const observer = new MutationObserver((records) => {
      historicalMutations += records.filter((record) => {
        const element = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement;
        return element?.closest('[data-entry-id="fixture-entry-1"]');
      }).length;
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    window.__chatProbe.longTasks = [];
    for (let index = 0; index < 30; index++) {
      window.__emitFixtureEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " x" } });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
    observer.disconnect();
    return { historicalMutations, deltaLongTasks: window.__chatProbe.longTasks };
  });
  assert.equal(result.historicalMutations, 0);
  live.content[0].text += " x".repeat(30);
  await fixture.page.evaluate((message) => window.__emitFixtureEvent({ type: "message_end", message }), live);
  await fixture.page.getByText(live.content[0].text, { exact: true }).waitFor({ state: "visible" });
  const final = assistant([text("Live final marker")]);
  await fixture.page.evaluate((message) => {
    window.__emitFixtureEvent({ type: "message_start", message });
    window.__emitFixtureEvent({ type: "message_end", message });
  }, final);
  await fixture.page.getByText("Live final marker", { exact: true }).waitFor({ state: "visible" });
  assert(await fixture.page.getByText(live.content[0].text, { exact: true }).isVisible());
  messages.push(live, final);
  await fixture.page.reload({ waitUntil: "networkidle" });
  await fixture.page.getByText(live.content[0].text, { exact: true }).waitFor({ state: "visible" });
  assert.equal(await fixture.page.getByText(live.content[0].text, { exact: true }).count(), 1);
  assert.equal(fixture.detailRequests.length, detailRequestCount);
  assert.deepEqual(fixture.pageErrors, []);
  return result;
}

try {
  const blocks = [
    { type: "thinking", thinking: "", deferred: true },
    text("Visibility marker before"), tool("first"), text("Visibility marker middle"),
    { type: "image", source: { type: "url", url: png } },
    tool("second"), text("# Visibility final heading\n\nVisibility marker final"), thinking("Tail reasoning marker"),
  ];
  const basicMessages = [user("Inspect visibility"), assistant(blocks), {
    role: "toolResult", toolCallId: "first", toolName: "read", content: [], deferred: true, contentLength: 100, timestamp: 3000,
  }];
  const basic = await fixture(basicMessages);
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
  assert.equal(basic.detailRequests.length, 0, "opening a process keeps its tool detail lazy");
  await basic.page.locator('[data-tool-call-id="first"]').click();
  await basic.page.getByText("Deferred result", { exact: true }).waitFor({ state: "visible" });
  assert.equal(basic.detailRequests.filter((path) => path.endsWith("/tool-result")).length, 1);
  await basic.page.locator('[data-tool-call-id="first"]').click();
  await basic.page.locator(".chat-process-summary").first().click();
  await basic.page.locator(`img[src="${png}"]`).click();
  await basic.page.getByRole("dialog").waitFor({ state: "visible" });
  await basic.page.keyboard.press("Escape");
  await basic.page.getByRole("dialog").waitFor({ state: "detached" });
  await basic.page.setViewportSize({ width: 390, height: 844 });
  const imageBox = await basic.page.locator(`img[src="${png}"]`).boundingBox();
  assert(imageBox && imageBox.width <= 390);
  await basic.page.setViewportSize({ width: 1280, height: 900 });
  assert.deepEqual(basic.pageErrors, []);
  console.log("PASS basic: pre-tool/inter-tool/final narrative, image, default folding, lazy requests, stable narrative DOM");
  console.log(JSON.stringify({ kind: "browser-streaming", ...await probeStreaming(basic, basicMessages) }));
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
    const stressMessages = [user("Stress prompt"), assistant(content)];
    const stress = await fixture(stressMessages);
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
    if (count === 500) console.log(JSON.stringify({ kind: "browser-streaming-after-stress", blocks: count, ...await probeStreaming(stress, stressMessages) }));
    await stress.context.close();
  }
} finally {
  await browser.close();
}
