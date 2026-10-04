// Warm pure-function benchmark. This measures plan/override work, not React or DOM layout.
// Folded and expanded preparation are measured separately: hidden children are lazy.
// Usage: node scripts/bench-chat-render-plan.mjs
import { performance } from "node:perf_hooks";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { buildChatRenderPlan, getAssistantMessageOverride } = await jiti.import("../lib/chat-render-plan.ts");
const { getMinimumVisibleRenderCount, getVisibleRenderWindow } = await jiti.import("../lib/chat-lazy-load.ts");
let checksum = 0;

function dataset(blockCount, rawEntries = 2, mixed = false, assistantSources = 1) {
  const content = Array.from({ length: blockCount }, (_, index) => {
    if (mixed && index % 3 === 0) return { type: "thinking", thinking: `reason ${index}` };
    if (mixed ? index % 3 === 1 : index % 2 === 0) return { type: "text", text: `Progress ${index}.` };
    return { type: "toolCall", toolCallId: `call-${index}`, toolName: "read", input: { path: "example.ts" } };
  });
  const messages = [
    { role: "user", content: "Inspect the fixture", timestamp: 1000 },
    ...Array.from({ length: assistantSources }, (_, index) => ({
      role: "assistant", provider: "test", model: "test",
      content: content.slice(Math.floor(index * blockCount / assistantSources), Math.floor((index + 1) * blockCount / assistantSources)),
      timestamp: 2000 + index,
    })),
    ...Array.from({ length: Math.max(0, rawEntries - 1 - assistantSources) }, (_, index) => ({ role: "toolResult", toolCallId: `call-${index}`, content: [{ type: "text", text: "ok" }], timestamp: 3000 })),
  ];
  return { messages, entryIds: messages.map((_, index) => `fixture-${index}`), isStreaming: false };
}

function describeAndOverride(options, includeOverrides, expanded = false) {
  const plan = buildChatRenderPlan(options);
  const visibleCount = getMinimumVisibleRenderCount(plan, 32);
  const { startIndex } = getVisibleRenderWindow(plan.items.length, visibleCount);
  const visible = plan.items.slice(startIndex);
  let overrides = 0;
  const walk = (items) => {
    for (const item of items) {
      if (item.kind === "process") {
        if (expanded) walk(item.children);
      }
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

function measure(options, includeOverrides, expanded = false, buildOnly = false) {
  const run = buildOnly
    ? () => { checksum += buildChatRenderPlan(options).items.length; }
    : () => describeAndOverride(options, includeOverrides, expanded);
  for (let index = 0; index < 40; index++) run();
  const samples = [];
  for (let index = 0; index < 100; index++) {
    const start = performance.now();
    run();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return { medianMs: Number(samples[50].toFixed(3)), p95Ms: Number(samples[95].toFixed(3)) };
}

const rows = [];
for (const [blocks, entries, mixed, sources] of [[500, 2, false, 1], [1000, 2, false, 1], [500, 80, false, 1], [1000, 160, false, 1], [800, 160, false, 80], [501, 2, true, 1], [1002, 2, true, 1]]) {
  const options = dataset(blocks, entries, mixed, sources);
  rows.push({
    blocks, rawEntries: entries, assistantSources: sources, shape: mixed ? "thinking/text/tool" : "text/tool",
    ...describeAndOverride(options, true),
    ...Object.fromEntries(Object.entries(measure(options, false, false, true)).map(([key, value]) => [`buildOnly${key[0].toUpperCase()}${key.slice(1)}`, value])),
    ...Object.fromEntries(Object.entries(measure(options, true)).map(([key, value]) => [`folded${key[0].toUpperCase()}${key.slice(1)}`, value])),
    ...Object.fromEntries(Object.entries(measure(options, true, true)).map(([key, value]) => [`expanded${key[0].toUpperCase()}${key.slice(1)}`, value])),
  });
}
console.table(rows);
console.log(JSON.stringify({ kind: "pure-function-only", node: process.version, checksum, results: rows }, null, 2));
