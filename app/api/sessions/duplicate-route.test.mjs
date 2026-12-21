import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createJiti } from "jiti";

const agentDir = mkdtempSync(join(tmpdir(), "pi-web-duplicate-agent-"));
// Keep the route's session index and scans out of the real ~/.pi/agent.
process.env.PI_CODING_AGENT_DIR = agentDir;
const sessionsDir = join(agentDir, "sessions", "encoded-project");
mkdirSync(sessionsDir, { recursive: true });

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST: duplicateSession } = await jiti.import("./[id]/duplicate/route.ts");
const { cacheSessionPath } = await jiti.import("../../../lib/session-reader.ts");

after(() => rmSync(agentDir, { recursive: true, force: true }));

function writeSourceSession(id) {
  const filePath = join(sessionsDir, `2026-08-14T00-00-00-000Z_${id}.jsonl`);
  const entries = [
    {
      type: "message", id: "u1", parentId: null, timestamp: "2026-08-14T00:00:01.000Z",
      message: { role: "user", content: "first question" },
    },
    {
      type: "message", id: "a1", parentId: "u1", timestamp: "2026-08-14T00:00:02.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "first answer" }] },
    },
    { type: "session_info", id: "n1", parentId: "a1", timestamp: "2026-08-14T00:00:03.000Z", name: "Named session" },
  ];
  writeFileSync(filePath, [
    {
      type: "session", version: 3, id, timestamp: "2026-08-14T00:00:00.000Z",
      cwd: "/tmp/duplicate-project",
    },
    ...entries,
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  cacheSessionPath(id, filePath);
  return { filePath, entries };
}

test("duplicate copies every entry into a new session with a fresh UUIDv7", async () => {
  const sourceId = "duplicate-source-session";
  const { filePath: sourcePath, entries } = writeSourceSession(sourceId);
  const response = await duplicateSession(
    new Request("http://localhost/api/sessions/duplicate-source-session/duplicate", { method: "POST" }),
    { params: Promise.resolve({ id: sourceId }) },
  );

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.notEqual(body.sessionId, sourceId);
  assert.match(body.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(body.filePath, sourcePath);
  assert.equal(existsSync(body.filePath), true);

  const copied = readFileSync(body.filePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const [header, ...copiedEntries] = copied;
  assert.equal(header.id, body.sessionId);
  assert.equal(header.parentSession, sourcePath);
  assert.equal(header.cwd, "/tmp/duplicate-project");
  assert.deepEqual(copiedEntries, entries);

  // The exposed SessionInfo powers the immediate sidebar selection. It carries
  // the same derived fields GET /api/sessions adds.
  assert.equal(body.session?.id, body.sessionId);
  assert.equal(body.session?.parentSessionId, sourceId);
  assert.equal(body.session?.messageCount, 2);
  assert.equal(body.session?.firstMessage, "first question");
  assert.equal(body.session?.projectRoot, "/tmp/duplicate-project");
  assert.equal(body.session?.sessionRole, "fork");

  // The original file is untouched.
  const original = readFileSync(sourcePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(original[0].id, sourceId);
  assert.equal(original[0].parentSession, undefined);
  assert.deepEqual(original.slice(1), entries);
});

test("duplicate refuses a running session", async (t) => {
  const sourceId = "duplicate-running-session";
  writeSourceSession(sourceId);
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[sourceId, {
    isAlive: () => true,
    isRunning: () => true,
    inner: { sessionManager: { getSessionFile: () => join(sessionsDir, "unused.jsonl") } },
    sessionFile: join(sessionsDir, "unused.jsonl"),
  }]]);
  t.after(() => { globalThis.__piSessions = previous; });

  const response = await duplicateSession(
    new Request("http://localhost/api/sessions/duplicate-running-session/duplicate", { method: "POST" }),
    { params: Promise.resolve({ id: sourceId }) },
  );
  assert.equal(response.status, 409);
});

test("duplicate refuses a subagent session, whose name encodes its run identity", async () => {
  const sourceId = "duplicate-subagent-session";
  const filePath = join(sessionsDir, `2026-08-14T00-00-00-000Z_${sourceId}.jsonl`);
  writeFileSync(filePath, [
    { type: "session", version: 3, id: sourceId, timestamp: "2026-08-14T00:00:00.000Z", cwd: "/tmp/duplicate-project" },
    { type: "session_info", id: "n1", parentId: null, timestamp: "2026-08-14T00:00:01.000Z", name: "subagent-worker-c486ba7a-1" },
    {
      type: "message", id: "u1", parentId: "n1", timestamp: "2026-08-14T00:00:02.000Z",
      message: { role: "user", content: "child work" },
    },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  cacheSessionPath(sourceId, filePath);

  const response = await duplicateSession(
    new Request(`http://localhost/api/sessions/${sourceId}/duplicate`, { method: "POST" }),
    { params: Promise.resolve({ id: sourceId }) },
  );
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /subagent/);
});
