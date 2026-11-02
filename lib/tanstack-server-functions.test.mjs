import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createJiti } from "jiti";

const fixture = mkdtempSync(join(tmpdir(), "pi-web-server-functions-"));
process.env.PI_CODING_AGENT_DIR = join(fixture, "agent");
after(() => rmSync(fixture, { recursive: true, force: true }));

// Load the real entry point with a transport spy. Any delegation here would
// expose the request to TanStack's server-function parsing.
const transportPath = join(fixture, "transport.mjs");
writeFileSync(transportPath, `
  export const requests = [];
  let downstream;
  export function setDownstream(handler) { downstream = handler; }
  export function createServerEntry(entry) { return entry; }
  export function configureHttpDispatcher() {}
  export default {
    fetch(request) {
      requests.push(request);
      return downstream(request);
    },
  };
`);
const jiti = createJiti(import.meta.url, {
  alias: {
    "@tanstack/react-start/server-entry": transportPath,
    "@/lib/http-dispatcher": transportPath,
    "@": process.cwd(),
  },
});
const transport = await jiti.import(transportPath);
const { getRequestSecurityRejection } = await jiti.import("./request-security.ts");
const { default: entry } = await jiti.import("../src/server.ts");
transport.setDownstream((request) => getRequestSecurityRejection(request)
  ?? new Response("Application route"));

const blockedPaths = [
  "/_serverFn",
  "/_serverFn/",
  "/_serverFn/function-id",
  "/_serverFn/function-id/extra",
  "/_serverFn?payload=%7Bmalformed-json&payload=%FF",
  "/_serverFn/function-id?payload=%7Bmalformed-json",
];

test("entry blocks unused server functions regardless of method, Host, or authentication", async () => {
  transport.requests.length = 0;
  process.env.PI_WEB_PASSWORD = "test-only password";
  try {
    const authorization = `Basic ${Buffer.from("pi:test-only password").toString("base64")}`;
    for (const method of ["GET", "POST", "HEAD", "OPTIONS", "PUT", "PATCH", "DELETE"]) {
      for (const headers of [
        { host: "localhost:30141" },
        { host: "attacker.example:30141" },
        { host: "localhost:30141", authorization },
      ]) {
        for (const path of blockedPaths) {
          const response = await entry.fetch(new Request(`http://localhost:30141${path}`, {
            method,
            headers,
          }));
          assert.equal(response.status, 404, `${method} ${path} (${headers.host})`);
          assert.equal(response.headers.get("www-authenticate"), null);
        }
      }
    }
    assert.equal(transport.requests.length, 0, "blocked requests must never reach the transport");
  } finally {
    delete process.env.PI_WEB_PASSWORD;
  }
});

test("entry rejects a large POST body without consuming it", async () => {
  transport.requests.length = 0;
  const body = "{" + "[".repeat(8 * 1024 * 1024);
  for (const path of ["/_serverFn", "/_serverFn/function-id"]) {
    const request = new Request(`http://localhost:30141${path}`, {
      method: "POST",
      headers: {
        host: "localhost:30141",
        "content-type": "application/json",
        "content-length": String(body.length),
      },
      body,
    });
    const response = await entry.fetch(request);
    assert.equal(response.status, 404);
    assert.equal(request.bodyUsed, false);
    assert.equal(request.body.locked, false);
  }
  assert.equal(transport.requests.length, 0);
});

test("entry leaves hostile streaming POST bodies and parser methods untouched", async () => {
  transport.requests.length = 0;
  for (const path of ["/_serverFn", "/_serverFn/function-id"]) {
    let pulls = 0;
    const body = new ReadableStream({
      pull() {
        pulls++;
        throw new Error("Hostile body must remain unread");
      },
    }, { highWaterMark: 0 });
    const request = new Request(`http://localhost:30141${path}`, {
      method: "POST",
      headers: {
        host: "attacker.example:30141",
        "content-type": "multipart/form-data; boundary=malformed",
      },
      body,
      duplex: "half",
    });
    for (const method of ["json", "text", "formData", "arrayBuffer", "blob", "clone"]) {
      request[method] = () => assert.fail(`entry called request.${method}()`);
    }
    const response = await entry.fetch(request);
    assert.equal(response.status, 404);
    assert.equal(pulls, 0);
    assert.equal(request.bodyUsed, false);
    assert.equal(request.body.locked, false);
  }
  assert.equal(transport.requests.length, 0);
});

test("entry preserves prefix boundaries and unrelated routes", async () => {
  transport.requests.length = 0;
  for (const path of [
    "/_serverFn-other",
    "/_serverFnSuffix/function-id",
    "/_serverfn/function-id",
    "/nested/_serverFn/function-id",
    "/_serverFn%2Ffunction-id",
    "/sw.js",
    "/manifest.webmanifest",
    "/_build/app.js",
    "/apiary",
  ]) {
    const request = new Request(`http://localhost:30141${path}`, {
      headers: { host: "attacker.example:30141" },
    });
    const response = await entry.fetch(request);
    assert.equal(response.status, 200, path);
    assert.equal(transport.requests.at(-1), request, "entry must forward the original request");
  }
});

test("entry preserves root/API Host, origin, and password guards downstream", async () => {
  transport.requests.length = 0;
  process.env.PI_WEB_PASSWORD = "test-only password";
  try {
    const authorization = `Basic ${Buffer.from("pi:test-only password").toString("base64")}`;
    for (const path of ["/", "/api", "/api/sessions"]) {
      for (const [headers, status] of [
        [{ host: "attacker.example:30141", authorization }, 403],
        [{ host: "localhost:30141" }, 401],
        [{ host: "localhost:30141", authorization: "Basic invalid" }, 401],
        [{ host: "localhost:30141", authorization }, 200],
      ]) {
        const request = new Request(`http://localhost:30141${path}`, { headers });
        const response = await entry.fetch(request);
        assert.equal(response.status, status, path);
        assert.equal(transport.requests.at(-1), request);
        if (status === 401) {
          assert.equal(response.headers.get("cache-control"), "no-store");
          assert.match(response.headers.get("www-authenticate"), /^Basic /);
        }
      }
    }
    const response = await entry.fetch(new Request("http://localhost:30141/api/sessions", {
      headers: {
        host: "localhost:30141",
        authorization,
        origin: "https://attacker.example",
        "sec-fetch-site": "cross-site",
      },
    }));
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "Untrusted API request" });
  } finally {
    delete process.env.PI_WEB_PASSWORD;
  }
});
