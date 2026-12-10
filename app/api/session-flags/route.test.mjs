import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createJiti } from "jiti";

const agentDir = mkdtempSync(join(tmpdir(), "pi-web-flags-route-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });
const route = await jiti.import("./route.ts");
const HOST = { Host: "localhost:30141", Origin: "http://localhost:30141" };
const request = (method, body, headers = {}) => new Request("http://localhost:30141/api/session-flags", {
  method,
  headers: { ...HOST, "Content-Type": "application/json", ...headers },
  ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
});

test("GET starts empty and reflects every PUT", async () => {
  const empty = await (await route.GET(request("GET"))).json();
  assert.deepEqual(empty, { starred: [], archived: [], pinnedRecent: [] });

  const starred = await (await route.PUT(request("PUT", { kind: "starred", ids: ["s1"], value: true }))).json();
  assert.deepEqual(starred.starred, ["s1"]);

  const archived = await (await route.PUT(request("PUT", { kind: "archived", ids: ["s2", "s3"], value: true }))).json();
  assert.deepEqual(archived.archived, ["s2", "s3"]);

  const pinned = await (await route.PUT(request("PUT", { kind: "pinnedRecent", ids: ["s4"], value: true }))).json();
  assert.deepEqual(pinned.pinnedRecent, ["s4"]);

  const unstarred = await (await route.PUT(request("PUT", { kind: "starred", ids: ["s1"], value: false }))).json();
  assert.deepEqual(unstarred.starred, []);

  const reread = await (await route.GET(request("GET"))).json();
  assert.deepEqual(reread, { starred: [], archived: ["s2", "s3"], pinnedRecent: ["s4"] });
});

test("malformed changes are rejected without touching the file", async () => {
  for (const body of [null, [], { kind: "nope", ids: ["a"], value: true },
    { kind: "starred", ids: [], value: true }, { kind: "starred", ids: ["a"], value: 1 }]) {
    const response = await route.PUT(request("PUT", body));
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(typeof (await response.json()).error, "string");
  }
  const malformed = await route.PUT(new Request("http://localhost:30141/api/session-flags", {
    method: "PUT", headers: { ...HOST, "Content-Type": "application/json" }, body: "{",
  }));
  assert.equal(malformed.status, 400);
  const current = await (await route.GET(request("GET"))).json();
  assert.deepEqual(current.archived, ["s2", "s3"]);
});

test("the route enforces request security and JSON content type", async () => {
  for (const method of ["GET", "PUT"]) {
    assert.equal((await route[method](request(method, { kind: "starred", ids: ["a"], value: true }, { "Sec-Fetch-Site": "cross-site" }))).status, 403);
    assert.equal((await route[method](request(method, { kind: "starred", ids: ["a"], value: true }, { Host: "evil.example" }))).status, 403);
  }
  assert.equal((await route.PUT(request("PUT", { kind: "starred", ids: ["a"], value: true }, { "Content-Type": "text/plain" }))).status, 415);
});
