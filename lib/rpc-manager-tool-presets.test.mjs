import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const root = mkdtempSync(join(tmpdir(), "pi-web-tool-presets-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.PI_OFFLINE = "1";
after(() => rmSync(root, { recursive: true, force: true }));

const { createJiti } = await import("jiti");
const {
  createAgentSessionServices,
  createAgentSessionFromServices,
  createCodemodeExtension,
  createToolSearchExtension,
  SessionManager,
  SettingsManager,
} = await import("@earendil-works/pi-coding-agent");
const { Type } = await import("@earendil-works/pi-ai");
const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");
const { AgentSessionWrapper } = await createJiti(import.meta.url, { moduleCache: false }).import("./rpc-manager.ts");

const DEFAULT = ["read", "bash", "edit", "write"];
const HELPERS = ["codemode", "tool_search"];

async function createHarness(t, { configuredHelpers = HELPERS, tools } = {}) {
  const base = mkdtempSync(join(root, "session-"));
  const cwd = join(base, "cwd");
  const agentDir = join(base, "agent");
  mkdirSync(cwd);
  mkdirSync(agentDir);
  const settings = { defaultTools: [...DEFAULT, ...configuredHelpers] };
  const saveSettings = () => writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
  saveSettings();
  let helperExposure = "model-only";
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager: SettingsManager.create(cwd, agentDir),
    resourceLoaderOptions: {
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        { name: "codemode", factory: createCodemodeExtension(), replaceable: true, builtin: true },
        { name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true },
        (pi) => {
          for (const [name, exposure, defaultActive] of [
            ["indirect_tool", "codemode", false],
            ["deferred_tool", "deferred", false],
            ["hidden_tool", "hidden", false],
            ["inactive_helper", "model-only", false],
            ["changing_helper", helperExposure, true],
          ]) {
            pi.registerTool({
              name,
              label: name,
              description: name,
              parameters: Type.Object({}),
              exposure,
              defaultActive,
              async execute() { return { content: [{ type: "text", text: "ok" }] }; },
            });
          }
        },
      ],
    },
  });
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage("ok")]);
  services.modelRuntime.registerNativeProvider(faux.provider);
  await services.modelRuntime.refresh({ allowNetwork: false });
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(cwd),
    model: services.modelRuntime.getModel("faux", "faux-1"),
    ...(tools !== undefined ? { tools } : {}),
  });
  const wrapper = new AgentSessionWrapper(session);
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  t.after(() => wrapper.destroy());
  return {
    session,
    wrapper,
    faux,
    async disableCodemodeAndHideHelper() {
      settings.extensions = ["-builtin:codemode"];
      helperExposure = "hidden";
      saveSettings();
      await wrapper.send({ type: "reload" });
    },
  };
}

async function select(wrapper, toolNames) {
  await wrapper.send({ type: "set_tools", toolNames });
}

function assertIndirectToolsStayUndeclared(session) {
  for (const name of ["indirect_tool", "deferred_tool", "hidden_tool", "inactive_helper"]) {
    assert.equal(session.getActiveToolNames().includes(name), false, `${name} should remain undeclared`);
  }
}

test("None -> Default restores configured discovery helpers, including after repeated None", async (t) => {
  const { session, wrapper, faux } = await createHarness(t);
  for (const name of HELPERS) assert.ok(session.getActiveToolNames().includes(name));

  await select(wrapper, []);
  assert.deepEqual(session.getActiveToolNames(), []);
  await select(wrapper, []);
  await select(wrapper, DEFAULT);

  for (const name of HELPERS) assert.ok(session.getActiveToolNames().includes(name), `${name} restored`);
  assertIndirectToolsStayUndeclared(session);
  assert.ok(session.getCallableToolNames().includes("indirect_tool"));
  assert.ok(session.getCallableToolNames().includes("deferred_tool"));
  await session.prompt("Confirm the restored loadout.");
  assert.equal(faux.state.callCount, 1);
  assert.equal(session.getLastAssistantText(), "ok");
});

test("None -> Default leaves unconfigured discovery helpers inactive", async (t) => {
  const { session, wrapper } = await createHarness(t, { configuredHelpers: [] });
  assert.ok(HELPERS.every((name) => !session.getActiveToolNames().includes(name)));
  await select(wrapper, []);
  await select(wrapper, DEFAULT);
  assert.ok(HELPERS.every((name) => !session.getActiveToolNames().includes(name)));
  assertIndirectToolsStayUndeclared(session);
});

test("restoration filters helpers disabled or hidden while None is selected", async (t) => {
  const { session, wrapper, disableCodemodeAndHideHelper } = await createHarness(t);
  assert.ok(session.getActiveToolNames().includes("changing_helper"));
  await select(wrapper, []);
  await disableCodemodeAndHideHelper();
  assert.equal(session.getAllTools().some((tool) => tool.name === "codemode"), false);
  assert.equal(session.getAllTools().find((tool) => tool.name === "changing_helper").exposure, "hidden");

  await select(wrapper, DEFAULT);
  assert.ok(session.getActiveToolNames().includes("tool_search"));
  assert.equal(session.getActiveToolNames().includes("codemode"), false);
  assert.equal(session.getActiveToolNames().includes("changing_helper"), false);
  assertIndirectToolsStayUndeclared(session);
});

test("preset changes preserve an immutable initially-empty tool allowlist", async (t) => {
  const { session, wrapper, faux } = await createHarness(t, { tools: [] });
  assert.deepEqual(session.getAllTools(), []);
  await select(wrapper, []);
  await select(wrapper, DEFAULT);
  assert.deepEqual(session.getAllTools(), []);
  assert.deepEqual(session.getActiveToolNames(), []);
  assert.deepEqual(session.getCallableToolNames(), []);
  await session.prompt("Chat without tools.");
  assert.equal(faux.state.callCount, 1);
});
