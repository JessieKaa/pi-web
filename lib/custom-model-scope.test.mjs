import assert from "node:assert/strict";
import test, { after } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const root = mkdtempSync(join(tmpdir(), "pi-web-custom-scope-"));
const agentDir = join(root, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
after(() => rmSync(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { adoptCustomModels, customModelKeys, missingCustomModelKeys, removeMissingCustomModelKeys, removeNoMatchPatterns } = await jiti.import("./custom-model-scope.ts");

test("custom models.json entries are picker keys", () => {
  assert.deepEqual(customModelKeys({
    providers: { one2api: { models: [{ id: "gpt-6.1-sol" }, { id: "  " }, "nope"] } },
  }), ["one2api/gpt-6.1-sol"]);
});

test("missing custom model entries are removed without touching other providers", () => {
  assert.deepEqual(removeMissingCustomModelKeys(
    ["one2api/gpt-5.5", "one2api/gpt-6-sol", "openai/gpt-4o"],
    new Set(["one2api/gpt-5.5", "one2api/gpt-6-sol"]),
    new Set(["one2api/gpt-6-sol"]),
  ), ["one2api/gpt-6-sol", "openai/gpt-4o"]);
});
test("unmatched exact patterns are removed while globs and unloaded providers remain", () => {
  assert.deepEqual(removeNoMatchPatterns(
    ["one2api/gpt-5.5", "one2api/gpt-6-sol", "commandcode/gpt-5.5", "one2api/gpt-*", "offline/gpt-5.5"],
    new Set(["one2api/gpt-6-sol"]),
  ), ["one2api/gpt-6-sol", "commandcode/gpt-5.5", "one2api/gpt-*", "offline/gpt-5.5"]);
});
test("a new custom model is adopted unless the user turned it off", () => {
  const customKeys = ["one2api/gpt-6-sol", "one2api/gpt-6.1-sol"];
  const visibleKeys = new Set(["one2api/gpt-6-sol"]);
  assert.deepEqual(missingCustomModelKeys({ customKeys, visibleKeys, disabledKeys: new Set() }), ["one2api/gpt-6.1-sol"]);
  assert.deepEqual(missingCustomModelKeys({ customKeys, visibleKeys, disabledKeys: new Set(["one2api/gpt-6.1-sol"]) }), []);
});

test("adoption preserves SDK-valid exact and fuzzy references with thinking pins", async (t) => {
  const { ModelRuntime, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { fauxProvider } = await import("@earendil-works/pi-ai/providers/faux");
  const { resolveVisibleModels } = await jiti.import("./model-scope.ts");
  const cwd = join(root, "cwd");
  mkdirSync(cwd);
  mkdirSync(agentDir, { recursive: true });
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
  const faux = fauxProvider({
    provider: "scope-review",
    models: [
      { id: "sonnet-latest", name: "Scope-Review/Fast Choice", reasoning: true },
      { id: "other-latest", reasoning: true },
      { id: "new-model", reasoning: true },
    ],
  });
  runtime.registerNativeProvider(faux.provider);
  await runtime.refresh({ allowNetwork: false });
  // Adoption reads the config's keys; the runtime already has these faux models.
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: { "scope-review": { models: [{ id: "new-model" }] } },
  }));

  for (const pattern of [
    "scope-review/SONNET-LATEST:high",
    "SCOPE-REVIEW/SONNET-LATEST:high",
    "  scope-review/SONNET-LATEST:high  ",
    "sonnet:high",
    "scope-review/Fast:high",
    "Fast Choice:high",
  ]) {
    await t.test(pattern, async () => {
      const settings = SettingsManager.create(cwd, agentDir);
      settings.setEnabledModels([pattern]);
      await settings.flush();
      const before = await resolveVisibleModels(runtime, settings.getEnabledModels());
      assert.deepEqual(before.visible.map((model) => `${model.provider}/${model.id}`), ["scope-review/sonnet-latest"]);
      assert.equal(before.thinkingLevelPins["scope-review/sonnet-latest"], "high");

      await adoptCustomModels(settings, runtime);

      const expected = [pattern, "scope-review/new-model"];
      assert.deepEqual(settings.getEnabledModels(), expected);
      assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).enabledModels, expected);
      const after = await resolveVisibleModels(runtime, settings.getEnabledModels());
      assert.deepEqual(after.visible.map((model) => model.id), ["sonnet-latest", "new-model"]);
      assert.equal(after.thinkingLevelPins["scope-review/sonnet-latest"], "high");
    });
  }

  await t.test("cleanup still removes actual misses from a loaded provider", async () => {
    const settings = SettingsManager.create(cwd, agentDir);
    settings.setEnabledModels(["scope-review/missing", "offline/not-loaded", "scope-review/sonnet-latest"]);
    await settings.flush();
    await adoptCustomModels(settings, runtime);
    assert.deepEqual(settings.getEnabledModels(), ["offline/not-loaded", "scope-review/sonnet-latest", "scope-review/new-model"]);
  });
});
