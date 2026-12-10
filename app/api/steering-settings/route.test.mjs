import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createJiti } from "jiti";

// As in cache-warming/route.test.mjs, import the handlers with jiti and mock
// the RPC registry for live-session checks. All disk access uses temporary dirs.
const root = mkdtempSync(join(tmpdir(), "pi-web-queue-modes-"));
const agentDir = join(root, "agent");
const cwd = join(root, "project");
mkdirSync(agentDir);
mkdirSync(cwd);
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(root, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });
const route = await jiti.import("./route.ts");
const HOST_HEADERS = { Host: "localhost:30141", Origin: "http://localhost:30141" };
const url = `http://localhost:30141/api/steering-settings?cwd=${encodeURIComponent(cwd)}`;
const request = (method, body, headers = {}) => new Request(url, {
  method,
  headers: { ...HOST_HEADERS, "Content-Type": "application/json", ...headers },
  ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
});
const stored = () => JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));

test("GET returns only the two default queue modes without a live session", async () => {
  const response = await route.GET(request("GET"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" });
});

test("PUT validates every known field before applying and returns 400 for malformed JSON", async () => {
  for (const body of [null, [], "all", 42, {}, { unknown: "all" },
    { steeringMode: "invalid" }, { followUpMode: false },
    { steeringMode: "all", followUpMode: null }, { steeringMode: {}, followUpMode: "all" }]) {
    const response = await route.PUT(request("PUT", body));
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(typeof (await response.json()).error, "string");
  }
  const malformed = await route.PUT(new Request(url, {
    method: "PUT", headers: { ...HOST_HEADERS, "Content-Type": "application/json" }, body: "{",
  }));
  assert.equal(malformed.status, 400);
  assert.deepEqual(await (await route.GET(request("GET"))).json(), {
    steeringMode: "one-at-a-time", followUpMode: "one-at-a-time",
  });
});

test("PUT persists both modes with no live session and re-reads them before responding", async () => {
  const response = await route.PUT(request("PUT", { steeringMode: "all", followUpMode: "all", unknown: { ignored: true } }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { steeringMode: "all", followUpMode: "all", sessions: 0 });
  assert.deepEqual(stored(), { steeringMode: "all", followUpMode: "all" });
  assert.deepEqual(await (await route.GET(request("GET"))).json(), { steeringMode: "all", followUpMode: "all" });
});

test("PUT accepts partial updates and preserves the other mode", async () => {
  for (const field of ["steeringMode", "followUpMode"]) {
    const response = await route.PUT(request("PUT", { [field]: "one-at-a-time" }));
    assert.equal(response.status, 200);
    const modes = await response.json();
    assert.equal(modes[field], "one-at-a-time");
    assert.equal(modes.sessions, 0);
    assert.deepEqual(stored(), { steeringMode: modes.steeringMode, followUpMode: modes.followUpMode });
  }
  assert.deepEqual(stored(), { steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" });
});

test("GET and PUT use optional cwd for project overrides while persisting globally", async () => {
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ steeringMode: "all" }));
  try {
    assert.deepEqual(await (await route.GET(request("GET"))).json(), { steeringMode: "all", followUpMode: "one-at-a-time" });
    const response = await route.PUT(request("PUT", { steeringMode: "one-at-a-time", followUpMode: "all" }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { steeringMode: "all", followUpMode: "all", sessions: 0 });
    assert.deepEqual(stored(), { steeringMode: "one-at-a-time", followUpMode: "all" });
  } finally {
    rmSync(join(cwd, ".pi"), { recursive: true });
  }
});

test("the route enforces request security and JSON content type", async () => {
  for (const method of ["GET", "PUT"]) {
    assert.equal((await route[method](request(method, { steeringMode: "all" }, { "Sec-Fetch-Site": "cross-site" }))).status, 403);
    assert.equal((await route[method](request(method, { steeringMode: "all" }, { Host: "evil.example" }))).status, 403);
  }
  assert.equal((await route.PUT(request("PUT", { steeringMode: "all" }, { "Content-Type": "text/plain" }))).status, 415);
});

test("RPC helpers prefer live settings, update every live session, and skip dead wrappers", async () => {
  const calls = [];
  const modes = { steeringMode: "one-at-a-time", followUpMode: "all" };
  const previousRegistry = globalThis.__piSessions;
  const live = (id) => ({
    isAlive: () => true,
    inner: {
      settingsManager: { getSteeringMode: () => modes.steeringMode, getFollowUpMode: () => modes.followUpMode },
      setSteeringMode: (mode) => { calls.push([id, "steering", mode]); modes.steeringMode = mode; },
      setFollowUpMode: (mode) => { calls.push([id, "follow-up", mode]); modes.followUpMode = mode; },
    },
  });
  globalThis.__piSessions = new Map([
    ["dead", { isAlive: () => false, inner: {} }],
    ["first", live("first")], ["second", live("second")],
  ]);
  try {
    const { applyRpcQueueModes, getRpcQueueModes } = await jiti.import("@/lib/rpc-manager.ts");
    assert.deepEqual(getRpcQueueModes(cwd), modes);
    assert.equal(applyRpcQueueModes({ steeringMode: "all" }, cwd), 2);
    assert.deepEqual(calls, [["first", "steering", "all"], ["second", "steering", "all"]]);
    assert.equal(getRpcQueueModes().followUpMode, "all", "partial updates do not touch the other mode");
    calls.length = 0;
    const response = await route.PUT(request("PUT", { steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", sessions: 2 });
    assert.deepEqual(calls, [
      ["first", "steering", "one-at-a-time"], ["first", "follow-up", "one-at-a-time"],
      ["second", "steering", "one-at-a-time"], ["second", "follow-up", "one-at-a-time"],
    ]);
  } finally {
    if (previousRegistry === undefined) delete globalThis.__piSessions;
    else globalThis.__piSessions = previousRegistry;
  }
});
