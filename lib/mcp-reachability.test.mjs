import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  canReachIndirectMcpTools,
  configuredExposures,
  filterReachableMcpServers,
  isMcpServerReachable,
} = await createJiti(import.meta.url).import("./mcp-reachability.ts");

const reach = (config, canReachIndirect) => isMcpServerReachable(config, { canReachIndirect });

test("exposure defaults to codemode and merges per-tool overrides", () => {
  assert.deepEqual([...configuredExposures({})], ["codemode"]);
  assert.deepEqual([...configuredExposures({ exposure: "deferred", toolExposure: { a: "hidden", b: "direct" } })].sort(),
    ["deferred", "direct", "hidden"]);
});

test("a hidden-only server is dropped even with indirect reach", () => {
  assert.equal(reach({ exposure: "hidden" }, true), false);
  assert.equal(reach({ exposure: "hidden", toolExposure: { a: "hidden" } }, true), false);
  assert.equal(reach({ exposure: "hidden", toolExposure: { a: "direct" } }, true), true);
});

test("direct tools always connect", () => {
  assert.equal(reach({ exposure: "direct" }, false), true);
  assert.equal(reach({ exposure: "codemode", toolExposure: { a: "direct" } }, false), true);
});

test("indirect-only servers need codemode or tool_search", () => {
  assert.equal(reach({ exposure: "codemode" }, true), true);
  assert.equal(reach({ exposure: "codemode" }, false), false);
  assert.equal(reach({ exposure: "deferred" }, false), false);
  assert.equal(reach({ toolExposure: { a: "codemode", b: "hidden" } }, false), false);
});

test("unknown exposure values stay reachable", () => {
  assert.equal(reach({ exposure: "weird" }, false), true);
});

test("the session tool allow-list decides indirect reach", () => {
  assert.equal(canReachIndirectMcpTools(undefined), true, "default preset activates codemode");
  assert.equal(canReachIndirectMcpTools([]), false, "tools disabled");
  assert.equal(canReachIndirectMcpTools(["read", "bash"]), false);
  assert.equal(canReachIndirectMcpTools(["read", "codemode"]), true);
  assert.equal(canReachIndirectMcpTools(["tool_search"]), true);
});

test("filtering keeps server objects intact and preserves order", () => {
  const servers = [
    { name: "direct", config: { exposure: "direct" } },
    { name: "codemode", config: { exposure: "codemode" } },
    { name: "hidden", config: { exposure: "hidden" } },
    { name: "other", config: {} },
  ];
  const withoutIndirect = filterReachableMcpServers(servers, { canReachIndirect: false });
  // `{}` defaults to codemode, so it needs indirect reach like the explicit one.
  assert.deepEqual(withoutIndirect.map((server) => server.name), ["direct"]);
  assert.equal(withoutIndirect[0], servers[0]);

  const withIndirect = filterReachableMcpServers(servers, { canReachIndirect: true });
  assert.deepEqual(withIndirect.map((server) => server.name), ["direct", "codemode", "other"]);
});
