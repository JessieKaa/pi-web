import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { createLazyMcpRegistrar } = await createJiti(import.meta.url).import("./mcp-lazy.ts");

const SERVERS = [
  { name: "chrome-devtools", config: { command: "npx", args: ["chrome-devtools-mcp"] } },
  { name: "rea", config: { command: "node", args: ["rea.mjs", "mcp"] } },
  { name: "hidden-one", config: { exposure: "hidden" } },
];

function makePi(tools = []) {
  const registered = [];
  const handlers = new Map();
  const pi = {
    registerMcpServer: (name, config) => registered.push({ name, config }),
    on: (event, handler) => { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    getAllTools: () => tools,
  };
  return { pi, registered, handlers };
}

const promptEvent = () => ({ systemPromptOptions: { sections: {} } });

function makeRegistrar({ tools, reachable = (server) => server.name !== "hidden-one" } = {}) {
  const harness = makePi(tools);
  let controls;
  const factory = createLazyMcpRegistrar({
    loadServers: () => SERVERS,
    isReachable: reachable,
    onControls: (value) => { controls = value; },
    waitMs: 20,
  });
  factory(harness.pi);
  return { ...harness, controls };
}

test("nothing connects until something asks for it", () => {
  const { registered, controls } = makeRegistrar();
  assert.deepEqual(registered, []);
  assert.deepEqual(controls.connected(), []);
});

test("tool_search registers the reachable servers and nothing else", async () => {
  const { registered, handlers, controls } = makeRegistrar();
  await handlers.get("tool_call")[0]({ toolName: "tool_search" });
  assert.deepEqual(registered.map((server) => server.name), ["chrome-devtools", "rea"]);
  assert.deepEqual(controls.connected(), ["chrome-devtools", "rea"]);
});

test("other tool calls do not connect anything", async () => {
  const { registered, handlers } = makeRegistrar();
  await handlers.get("tool_call")[0]({ toolName: "bash" });
  await handlers.get("tool_call")[0]({ toolName: "codemode" });
  assert.deepEqual(registered, []);
});

test("registration is idempotent and reports only what it added", async () => {
  const { registered, handlers, controls } = makeRegistrar();
  await handlers.get("tool_call")[0]({ toolName: "tool_search" });
  const second = await controls.connect();
  assert.deepEqual(second, ["chrome-devtools", "rea"]);
  assert.equal(registered.length, 2, "no duplicate registration");
});

test("a manual connect can target one server by name", async () => {
  const { registered, controls } = makeRegistrar();
  const connected = await controls.connect(["REA"]);
  assert.deepEqual(connected, ["rea"]);
  assert.deepEqual(registered.map((server) => server.name), ["rea"]);
  const unknown = await controls.connect(["missing"]);
  assert.deepEqual(unknown, ["rea"], "unknown names add nothing");
  assert.equal(registered.length, 1);
});

test("the reachability filter keeps hidden servers out of manual connects", async () => {
  const { registered, controls } = makeRegistrar();
  await controls.connect(["hidden-one"]);
  assert.deepEqual(registered, []);
});

test("connect returns promptly when the tools never appear", async () => {
  const { controls } = makeRegistrar();
  const startedAt = Date.now();
  await controls.connect();
  assert.ok(Date.now() - startedAt < 500, "the wait loop is bounded by waitMs");
});

test("a prompt section names the configured-but-unconnected servers", async () => {
  const { handlers, controls } = makeRegistrar();
  const first = promptEvent();
  await handlers.get("before_agent_start")[0](first);
  assert.match(first.systemPromptOptions.sections.mcp_lazy, /chrome-devtools, rea/);
  assert.doesNotMatch(first.systemPromptOptions.sections.mcp_lazy, /hidden-one/);

  await controls.connect();
  const second = promptEvent();
  second.systemPromptOptions.sections.mcp_lazy = "stale";
  await handlers.get("before_agent_start")[0](second);
  assert.equal(second.systemPromptOptions.sections.mcp_lazy, undefined, "nothing pending removes the section");
});
