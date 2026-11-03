import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const agentEventsSource = await readFile(new URL("./[id]/events/route.ts", import.meta.url), "utf8");
const runningEventsSource = await readFile(new URL("./running/events/route.ts", import.meta.url), "utf8");
const agentEventStreamSource = await readFile(new URL("../../../lib/agent-event-stream.ts", import.meta.url), "utf8");

test("agent SSE distinguishes passive observation from explicit active activation", () => {
  assert.match(agentEventsSource, /searchParams\.get\("mode"\)/);
  assert.match(agentEventsSource, /const mode = requestedMode \?\? "active"/);
  assert.match(agentEventsSource, /mode !== "passive" && mode !== "active"/);
  assert.match(agentEventsSource, /status: 400/);
  assert.match(agentEventsSource, /sessionPromise = mode === "active"[\s\S]*?startRpcSession/);
  assert.match(agentEventsSource, /: Promise\.resolve\(null\)/);
  assert.match(agentEventsSource, /dependencies\.createStream\(req, id, sessionPromise, mode\)/);
  assert.doesNotMatch(agentEventsSource, /await startRpcSession\(/);
  assert.match(agentEventsSource, /if \(req\.signal\.aborted\) return new Response\(null, \{ status: 204 \}\)/);
  assert.match(agentEventsSource, /"Cache-Control": "no-cache, no-transform"/);
  assert.match(agentEventsSource, /"X-Accel-Buffering": "no"/);
});

test("SSE routes reuse one TextEncoder per stream", () => {
  for (const source of [agentEventStreamSource, runningEventsSource]) {
    assert.equal((source.match(/new TextEncoder\(\)/g) ?? []).length, 1);
    assert.match(source, /controller\.enqueue\(encoder\.encode\(/);
  }
});

test("running SSE heartbeat carries a snapshot so clients can detect a dead socket", () => {  assert.match(
    runningEventsSource,
    /const heartbeat = setInterval\(\(\) => \{[\s\S]*?encode\(\{ type: "running", runningSessionIds: getRunningRpcSessionIds\(\) \}\)[\s\S]*?\}, 30_000\);/,
  );
  // Comment-only keepalives never reach client code, so they cannot distinguish
  // a live stream from a half-open one.
  assert.doesNotMatch(runningEventsSource, /encoder\.encode\(":\\n\\n"\)/);
  assert.match(runningEventsSource, /req\.signal\?\.removeEventListener\("abort", cleanup\)/);
});

test("long-lived SSE responses are closable during process shutdown", () => {
  // `server.close()` resolves only once every response has ended, so a sidebar
  // or file-tab stream that outlives SIGTERM used to add its full graceful
  // drain timeout to every `systemctl --user restart`.
  assert.match(runningEventsSource, /import \{ registerShutdownStream \} from "@\/lib\/agent-event-stream"/);
  assert.match(runningEventsSource, /const unregister = registerShutdownStream\(cleanup\)/);
  assert.match(agentEventStreamSource, /export function registerShutdownStream\(close: \(\) => void\): \(\) => void/);
  assert.match(agentEventStreamSource, /for \(const close of \[\.\.\.openEventStreams\]\) close\(\)/);
});
