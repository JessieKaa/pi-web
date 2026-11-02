import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { join } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { gzipSync } from "node:zlib";
import test from "node:test";
import { createJiti } from "jiti";

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "ALL_PROXY",
  "all_proxy",
];

test("application and SDK dispatchers resolve patched Undici 8 releases", () => {
  const appRequire = createRequire(import.meta.url);
  const sdkRequire = createRequire(join(getPackageDir(), "dist", "index.js"));
  // Resolve from both consumers: the SDK can have a separate nested copy.
  for (const [consumer, require] of [["application", appRequire], ["SDK", sdkRequire]]) {
    const { version } = require("undici/package.json");
    const [major, minor, patch] = version.split(".").map(Number);
    assert.ok(
      major === 8 && (minor > 12 || (minor === 12 && patch >= 3)),
      `${consumer} resolves Undici ${version}; expected >=8.12.3 <9`,
    );
  }
});

test("configures HTTP_PROXY, HTTPS_PROXY, and NO_PROXY for global fetch", { timeout: 10_000 }, async (t) => {
  const originalEnv = new Map(PROXY_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of PROXY_ENV_KEYS) delete process.env[key];

  const connectTargets = [];
  const tunneledRequests = [];
  const proxyRequests = [];
  const directRequests = [];
  const text = "gzip compatibility: Résumé 安全";
  let streamClosed;
  const proxy = createServer((req, res) => {
    // The same loopback server accepts origin-form requests for NO_PROXY.
    if (req.url === "/direct") {
      directRequests.push(req.url);
      res.end("direct response");
      return;
    }
    // undici >= 8.7 sends http:// targets to the proxy in absolute-form
    // (no CONNECT tunnel); https:// targets still use a CONNECT tunnel.
    proxyRequests.push(req.url);
    if (req.url === "http://target.invalid/gzip") {
      const body = gzipSync(text);
      res.writeHead(200, { "Content-Encoding": "gzip", "Content-Length": body.length });
      res.end(body);
      return;
    }
    if (req.url === "http://target.invalid/stream") {
      streamClosed = once(res, "close", { signal: AbortSignal.timeout(2_000) });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: first\n\n");
      return; // Keep the response open until the client aborts.
    }
    res.writeHead(204, { Connection: "close" });
    res.end();
  });
  proxy.on("connect", (req, socket) => {
    connectTargets.push(req.url);
    if (req.url?.endsWith(":80")) {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.once("data", (chunk) => {
        tunneledRequests.push(chunk.toString("utf8").split("\r\n", 1)[0]);
        socket.end("HTTP/1.1 204 No Content\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      });
      return;
    }
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");

  t.after(async () => {
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve, reject) => {
      proxy.close((error) => error ? reject(error) : resolve());
      proxy.closeAllConnections();
    });
  });

  const address = proxy.address();
  assert.ok(address && typeof address === "object");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  process.env.HTTP_PROXY = proxyUrl;
  process.env.HTTPS_PROXY = proxyUrl;
  process.env.NO_PROXY = "127.0.0.1";

  const jiti = createJiti(import.meta.url);
  const { configureHttpDispatcher } = await jiti.import("./http-dispatcher.ts");
  const { getGlobalDispatcher, setGlobalDispatcher } = await import("undici");
  const originalDispatcher = getGlobalDispatcher();
  const webGlobals = new Map(
    ["fetch", "Headers", "Request", "Response", "FormData", "WebSocket", "EventSource"].map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)],
    ),
  );
  const originalConfigured = globalThis.__piWebHttpDispatcherConfigured;
  t.after(async () => {
    const configuredDispatcher = getGlobalDispatcher();
    setGlobalDispatcher(originalDispatcher);
    await configuredDispatcher.destroy();
    for (const [key, descriptor] of webGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    if (originalConfigured === undefined) delete globalThis.__piWebHttpDispatcherConfigured;
    else globalThis.__piWebHttpDispatcherConfigured = originalConfigured;
  });

  assert.throws(() => configureHttpDispatcher(-1), /Invalid HTTP idle timeout/);
  configureHttpDispatcher(2_000);

  const dispatcher = getGlobalDispatcher();
  configureHttpDispatcher(5_000);
  assert.equal(getGlobalDispatcher(), dispatcher, "configuration should be idempotent");

  const httpResponse = await fetch("http://target.invalid/through-http-proxy", {
    signal: AbortSignal.timeout(2_000),
  });
  assert.equal(httpResponse.status, 204);
  assert.deepEqual(proxyRequests, ["http://target.invalid/through-http-proxy"]);
  assert.deepEqual(tunneledRequests, []);

  await assert.rejects(fetch("https://target.invalid/through-https-proxy", {
    signal: AbortSignal.timeout(2_000),
  }));
  assert.deepEqual(connectTargets, ["target.invalid:443"]);

  const gzipResponse = await fetch("http://target.invalid/gzip", {
    signal: AbortSignal.timeout(2_000),
  });
  assert.equal(gzipResponse.headers.get("content-encoding"), "gzip");
  assert.equal(await gzipResponse.text(), text);

  const controller = new AbortController();
  const streamResponse = await fetch("http://target.invalid/stream", {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2_000)]),
  });
  const reader = streamResponse.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.equal(new TextDecoder().decode(first.value), "data: first\n\n");
  const pendingRead = reader.read();
  controller.abort();
  await assert.rejects(pendingRead, { name: "AbortError" });
  await streamClosed;
  reader.releaseLock();

  // A terminated body must leave the dispatcher usable for subsequent requests.
  const afterAbort = await fetch("http://target.invalid/after-abort", {
    signal: AbortSignal.timeout(2_000),
  });
  assert.equal(afterAbort.status, 204);
  assert.deepEqual(proxyRequests, [
    "http://target.invalid/through-http-proxy",
    "http://target.invalid/gzip",
    "http://target.invalid/stream",
    "http://target.invalid/after-abort",
  ]);

  const proxiedRequestCount = proxyRequests.length;
  const directResponse = await fetch(`${proxyUrl}/direct`, {
    signal: AbortSignal.timeout(2_000),
  });
  assert.equal(await directResponse.text(), "direct response");
  assert.deepEqual(directRequests, ["/direct"]);
  assert.equal(proxyRequests.length, proxiedRequestCount);
});
