import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { cacheSessionPath, invalidateSessionPathCache } = await jiti.import("./session-reader.ts");
const { splitSessionReferenceSegments } = await jiti.import("./session-reference-block.ts");
const id = "12345678-1234-1234-1234-123456789abc";

test("RPC prompt, steer and follow_up receive expanded on-disk branch transcripts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-session-reference-"));
  const file = join(dir, `${id}.jsonl`);
  const timestamp = "2026-01-01T00:00:00.000Z";
  await writeFile(file, [
    { type: "session", version: 3, id, cwd: dir, timestamp, leafId: "bbbbbbbb" },
    { type: "message", id: "aaaaaaaa", parentId: null, timestamp, message: { role: "user", content: "earlier root" } },
    { type: "message", id: "bbbbbbbb", parentId: "aaaaaaaa", timestamp, message: { role: "user", content: "chosen branch" } },
    { type: "message", id: "cccccccc", parentId: "aaaaaaaa", timestamp, message: { role: "user", content: "other branch" } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  cacheSessionPath(id, file);
  const received = [];
  const wrapper = new AgentSessionWrapper({
    isBashRunning: false, isStreaming: false, extensionRunner: {},
    sessionManager: { getCwd: () => dir }, agent: { state: {} },
    getContextUsage: () => null, getSteeringMessages: () => [], getFollowUpMessages: () => [],
    prompt: async (message, options) => { received.push(message); options.preflightResult(true); },
    steer: async (message) => { received.push(message); },
    followUp: async (message) => { received.push(message); },
    dispose() {},
  });
  t.after(async () => {
    wrapper.destroy();
    invalidateSessionPathCache(id);
    await rm(dir, { recursive: true, force: true });
  });
  for (const type of ["prompt", "steer", "follow_up"]) await wrapper.send({ type, message: `Use context\n\n[Old chat](#session:${id})` });
  assert.equal(received.length, 3);
  for (const message of received) {
    assert.match(message, /user: earlier root/);
    assert.match(message, /user: chosen branch/);
    assert.doesNotMatch(message, /other branch/);
    const reference = splitSessionReferenceSegments(message)[1];
    assert.equal(reference.kind, "reference");
    assert.equal(reference.path, file);
    assert.equal(reference.cwd, dir);
    assert.equal(reference.messages, 2);
    assert.match(reference.modified, /^\d{4}-.*Z$/);
  }
  await rm(file);
  const literal = `[Missing](#session:${id})`;
  await wrapper.send({ type: "prompt", message: literal });
  assert.equal(received.at(-1), literal);
});
