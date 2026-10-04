// Pure-function benchmark. This measures plan/override work, not React or DOM layout.
// Usage: node scripts/bench-chat-render-plan.mjs
import { performance } from "node:perf_hooks";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { buildChatRenderPlan, getAssistantMessageOverride } = await jiti.import("../lib/chat-render-plan.ts");
const { getMinimumVisibleRenderCount, getVisibleRenderWindow } = await jiti.import("../lib/chat-lazy-load.ts");
let checksum = 0;

function dataset(blockCount, rawEntries = 2, mixed = false) {
  const content = Array.from({ length: blockCount }, (_, index) => {
    if (mixed && index % 3 === 0) return { type: "thinking", thinking: `reason ${index}` };
    if (mixed ? index % 3 === 1 : index % 2 === 0) return { type: "text", text: `Progress ${index}.` };
    return { type: "toolCall", toolCallId: `call-${index}`, toolName: "read", input: { path: "example.ts" } };
  });
  const messages = [
    { role: "user", content: "Inspect the fixture", timestamp: 1000 },
    { role: "assistant", provider: "test", model: "test", content, timestamp: 2000 },
    ...Array.from({ length: rawEntries - 2 }, (_, index) => ({ role: "toolResult", toolCallId: `call-${index}`, content: [{ type: "text", text: "ok" }], timestamp: 3000 })),
  ];
  return { messages, entryIds: messages.map((_, index) => `fixture-${index}`), isStreaming: false };
}

function describeAndOverride(options, includeOverrides) {
  const plan = buildChatRenderPlan(options);
  const visibleCount = getMinimumVisibleRenderCount(plan, 32);
  const { startIndex } = getVisibleRenderWindow(plan.items.length, visibleCount);
  const visible = plan.items.slice(startIndex);
  let overrides = 0;
  const walk = (items) => {
    for (const item of items) {
      if (item.kind === "process") walk(item.children);
      else if (item.kind === "message" && options.messages[item.sourceIndex].role === "assistant") {
        if (includeOverrides) getAssistantMessageOverride(options.messages[item.sourceIndex], item.assistantBlocks, item.omitUsage, item.omitStatus, item.assistantBlockIndices);
        overrides++;
      }
    }
  };
  walk(visible);
  checksum += plan.items.length;
  return {
    planItems: plan.items.length,
    visibleItems: visible.length,
    topNarrativeFragments: visible.filter((item) => item.kind === "message" && item.assistantBlocks?.some((block) => block.type === "text")).length,
    overrideDescriptors: overrides,
  };
}

function measure(options, includeOverrides) {
  for (let index = 0; index < 40; index++) describeAndOverride(options, includeOverrides);
  const samples = [];
  for (let index = 0; index < 100; index++) {
    const start = performance.now();
    describeAndOverride(options, includeOverrides);
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return { medianMs: Number(samples[50].toFixed(3)), p95Ms: Number(samples[95].toFixed(3)) };
}

const rows = [];
for (const [blocks, entries, mixed] of [[500, 2, false], [1000, 2, false], [500, 80, false], [1000, 160, false], [501, 2, true], [1002, 2, true]]) {
  const options = dataset(blocks, entries, mixed);
  rows.push({
    blocks, rawEntries: entries, shape: mixed ? "thinking/text/tool" : "text/tool",
    ...describeAndOverride(options, true),
    planMedianMs: measure(options, false).medianMs,
    ...Object.fromEntries(Object.entries(measure(options, true)).map(([key, value]) => [`planAndOverride${key[0].toUpperCase()}${key.slice(1)}`, value])),
  });
}
console.table(rows);
console.log(JSON.stringify({ kind: "pure-function-only", node: process.version, checksum, results: rows }, null, 2));
