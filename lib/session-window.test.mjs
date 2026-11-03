import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  SESSION_MESSAGE_WINDOW,
  parseSessionWindowParams,
  sliceSessionContext,
  mergeWindowedHistory,
} = await jiti.import("./session-window.ts");

test("defaults the history window to 80 messages", () => {
  assert.equal(SESSION_MESSAGE_WINDOW, 80);
  assert.deepEqual(parseSessionWindowParams(new URLSearchParams()), { limit: 80 });
  assert.deepEqual(
    parseSessionWindowParams(new URLSearchParams("limit=5&before=abc&leafId=leaf-1")),
    { limit: 5, before: "abc", leafId: "leaf-1" },
  );
  assert.equal(parseSessionWindowParams(new URLSearchParams("limit=9999")).limit, 500);
  assert.equal(parseSessionWindowParams(new URLSearchParams("limit=nope")).limit, 80);
});

test("slices context to the newest page and pages backward with before", () => {
  const context = {
    messages: ["a", "b", "c", "d", "e"].map((content) => ({ role: "user", content })),
    entryIds: ["a", "b", "c", "d", "e"],
    thinkingLevel: "off",
    model: null,
  };

  const first = sliceSessionContext(context, { limit: 2 });
  assert.deepEqual(first.context.entryIds, ["d", "e"]);
  assert.equal(first.hasMore, true);

  const older = sliceSessionContext(context, { limit: 2, before: "d" });
  assert.deepEqual(older.context.entryIds, ["b", "c"]);
  assert.equal(older.hasMore, true);

  const oldest = sliceSessionContext(context, { limit: 2, before: "b" });
  assert.deepEqual(oldest.context.entryIds, ["a"]);
  assert.equal(oldest.hasMore, false);

  const missing = sliceSessionContext(context, { limit: 2, before: "missing" });
  assert.deepEqual(missing.context.entryIds, []);
  assert.equal(missing.hasMore, false);
});

test("tool results do not consume the visible window", () => {
  const messages = [];
  const entryIds = [];
  for (let i = 0; i < 3; i++) {
    messages.push({ role: "user", content: `u${i}` });
    entryIds.push(`u${i}`);
    messages.push({ role: "toolResult", content: `t${i}` });
    entryIds.push(`t${i}`);
  }
  const page = sliceSessionContext(
    { messages, entryIds, thinkingLevel: "off", model: null },
    { limit: 2 },
  );
  assert.deepEqual(page.context.entryIds, ["u1", "t1", "u2", "t2"]);
  assert.equal(page.hasMore, true);
});

test("transcript pages by entries while context pages by visible messages", () => {
  const context = {
    messages: [
      { role: "user", content: "old" },
      { role: "toolResult", content: "old result" },
      { role: "assistant", content: "new" },
      { role: "toolResult", content: "new result" },
    ],
    entryIds: ["u1", "t1", "a1", "t2"],
    thinkingLevel: "off", model: null,
  };
  const transcript = sliceSessionContext(context, { limit: 2, mode: "entries" });
  const modelContext = sliceSessionContext(context, { limit: 2, mode: "visible" });
  // Entries mode backfills the mid-turn cut (a1) to the user anchor at index
  // 0, so a transcript that fits the budget arrives as a complete prefix.
  assert.deepEqual(transcript.context.entryIds, ["u1", "t1", "a1", "t2"]);
  assert.equal(transcript.hasMore, false);
  assert.deepEqual(modelContext.context.entryIds, ["u1", "t1", "a1", "t2"]);
  assert.equal(modelContext.hasMore, false);
  assert.deepEqual(sliceSessionContext(context, { limit: 2, before: "a1", mode: "entries" }).context.entryIds, ["u1", "t1"]);
});

const fillerAssistant = (i) => ({ role: "assistant", content: [{ type: "text", text: `a${i}` }] });

const transcriptContext = (messages) => ({
  messages,
  entryIds: messages.map((_, i) => `e${i}`),
  thinkingLevel: "off",
  model: null,
});

test("entries mode backfills to a turn anchor just outside the window", () => {
  const messages = [{ role: "user", content: "q0" }];
  for (let i = 1; i < 90; i++) messages.push(fillerAssistant(i));
  messages[4] = { role: "user", content: "q4" }; // anchor 6 entries before the naive cut
  const page = sliceSessionContext(transcriptContext(messages), { limit: 80, mode: "entries" });
  assert.equal(page.context.entryIds.length, 86);
  assert.equal(page.context.entryIds[0], "e4");
  assert.equal(page.headAnchored, true);
  assert.equal(page.context.entryIds.at(-1), "e89");
  assert.equal(page.hasMore, true);
});

test("entries mode does not extend when the cut already lands on an anchor", () => {
  const messages = [{ role: "user", content: "q0" }];
  for (let i = 1; i < 90; i++) messages.push(fillerAssistant(i));
  messages[10] = { role: "user", content: "q10" };
  const page = sliceSessionContext(transcriptContext(messages), { limit: 80, mode: "entries" });
  assert.equal(page.context.entryIds.length, 80);
  assert.equal(page.context.entryIds[0], "e10");
  assert.equal(page.hasMore, true);
});

test("entries mode keeps the bounded window when the nearest anchor exceeds the entry cap", () => {
  const messages = [{ role: "user", content: "q0" }];
  for (let i = 1; i < 200; i++) messages.push(fillerAssistant(i));
  messages[10] = { role: "user", content: "q10" }; // 110 entries before the naive cut: unreachable
  const page = sliceSessionContext(transcriptContext(messages), { limit: 80, mode: "entries" });
  assert.equal(page.context.entryIds.length, 80);
  assert.equal(page.context.entryIds[0], "e120");
  assert.equal(page.headAnchored, false);
  assert.equal(page.hasMore, true);
});

test("entries mode keeps the bounded window when backfill would exceed the byte cap", () => {
  const messages = [{ role: "user", content: "q0" }];
  for (let i = 1; i < 100; i++) messages.push(fillerAssistant(i));
  messages[5] = { role: "user", content: "q5" }; // anchor only 15 entries back...
  messages[10] = { role: "assistant", content: [{ type: "text", text: "x".repeat(300 * 1024) }] }; // ...but past a huge entry
  const page = sliceSessionContext(transcriptContext(messages), { limit: 80, mode: "entries" });
  assert.equal(page.context.entryIds.length, 80);
  assert.equal(page.context.entryIds[0], "e20");
  assert.equal(page.hasMore, true);
});

test("compaction summaries and custom entries after a final answer anchor the backfill", () => {
  const withCompaction = [{ role: "user", content: "q0" }];
  for (let i = 1; i < 90; i++) withCompaction.push(fillerAssistant(i));
  withCompaction[7] = { role: "custom", customType: "compaction", content: "summary" };
  const compacted = sliceSessionContext(transcriptContext(withCompaction), { limit: 80, mode: "entries" });
  assert.equal(compacted.context.entryIds[0], "e7");
  assert.equal(compacted.context.entryIds.length, 83);

  const withCustom = [{ role: "user", content: "q0" }];
  for (let i = 1; i < 90; i++) withCustom.push(fillerAssistant(i));
  // Preceded by a final text answer at index 6, this custom entry is an anchor.
  withCustom[7] = { role: "custom", customType: "extension-ui", content: "card" };
  const afterAnswer = sliceSessionContext(transcriptContext(withCustom), { limit: 80, mode: "entries" });
  assert.equal(afterAnswer.context.entryIds[0], "e7");
  assert.equal(afterAnswer.headAnchored, true);
  assert.equal(afterAnswer.context.entryIds.length, 83);

  const withOrphanCustom = [{ role: "user", content: "q0" }];
  for (let i = 1; i < 90; i++) withOrphanCustom.push(fillerAssistant(i));
  withOrphanCustom[6] = { role: "assistant", content: [{ type: "thinking", thinking: "..." }] };
  withOrphanCustom[7] = { role: "custom", customType: "extension-ui", content: "card" };
  const orphan = sliceSessionContext(transcriptContext(withOrphanCustom), { limit: 80, mode: "entries" });
  // Custom after a thinking-only assistant is not an anchor; the walk reaches the complete prefix.
  assert.equal(orphan.context.entryIds[0], "e0");
  assert.equal(orphan.hasMore, false);
});

test("a capped mid-turn custom head remains distinct from a real extension anchor", () => {
  const messages = [{ role: "user", content: "q0" }];
  for (let i = 1; i < 200; i++) messages.push(fillerAssistant(i));
  messages[119] = { role: "assistant", content: [{ type: "thinking", thinking: "..." }] };
  messages[120] = { role: "custom", customType: "extension-ui", content: "mid-turn card" };
  const page = sliceSessionContext(transcriptContext(messages), { limit: 80, mode: "entries" });
  assert.equal(page.context.entryIds[0], "e120");
  assert.equal(page.headAnchored, false);
});

test("entries backfill keeps before paging progressive and disjoint", () => {
  const messages = [];
  for (let i = 0; i < 200; i++) messages.push(fillerAssistant(i));
  messages[0] = { role: "user", content: "q0" };
  messages[75] = { role: "user", content: "q75" };
  messages[170] = { role: "user", content: "q170" };
  const context = transcriptContext(messages);

  const first = sliceSessionContext(context, { limit: 80, mode: "entries" });
  // Naive cut at 120 backfills to the anchor at 75 (45 extra entries, within the cap).
  assert.equal(first.context.entryIds[0], "e75");
  assert.equal(first.context.entryIds.length, 125);
  assert.equal(first.hasMore, true);

  const older = sliceSessionContext(context, { limit: 80, mode: "entries", before: first.context.entryIds[0] });
  assert.equal(older.context.entryIds[0], "e0");
  assert.equal(older.context.entryIds.length, 75);
  assert.equal(older.hasMore, false);

  const overlap = older.context.entryIds.filter((id) => first.context.entryIds.includes(id));
  assert.deepEqual(overlap, []);
});

test("visible mode ignores segment anchors and never backfills", () => {
  const messages = [];
  for (let i = 0; i < 90; i++) messages.push(fillerAssistant(i));
  messages[4] = { role: "user", content: "q4" };
  const context = transcriptContext(messages);
  const entries = sliceSessionContext(context, { limit: 80, mode: "entries" });
  assert.equal(entries.context.entryIds[0], "e4"); // backfilled
  const visible = sliceSessionContext(context, { limit: 80, mode: "visible" });
  assert.equal(visible.context.entryIds.length, 80);
  assert.equal(visible.context.entryIds[0], "e10"); // no backfill
  assert.equal(visible.hasMore, true);
});

test("mergeWindowedHistory keeps live messages that disk has not indexed yet", () => {
  const live = { role: "assistant", content: [{ type: "text", text: "done" }] };
  const merged = mergeWindowedHistory(
    [{ role: "user", content: "hi" }, live],
    ["u1"],
    [{ role: "user", content: "hi" }],
    ["u1"],
  );
  assert.equal(merged.entryIds.length, 1);
  assert.equal(merged.items.length, 2);
  assert.equal(merged.items[1], live);

  const caughtUp = mergeWindowedHistory(
    [{ role: "user", content: "hi" }, live],
    ["u1"],
    [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "text", text: "done" }] }],
    ["u1", "a1"],
  );
  assert.deepEqual(caughtUp.entryIds, ["u1", "a1"]);
  assert.equal(caughtUp.items.length, 2);

  const emptyIncoming = mergeWindowedHistory(["live"], ["u1"], [], []);
  assert.deepEqual(emptyIncoming.items, ["live"]);
  assert.deepEqual(emptyIncoming.entryIds, ["u1"]);
});

test("mergeWindowedHistory drops thinking-only live rows once disk has the answer", () => {
  const thinking = { role: "assistant", content: [{ type: "thinking", thinking: "..." }] };
  const answer = { role: "assistant", content: [{ type: "text", text: "done" }] };
  const merged = mergeWindowedHistory(
    [{ role: "user", content: "hi" }, thinking],
    ["u1"],
    [{ role: "user", content: "hi" }, answer],
    ["u1", "a1"],
  );
  assert.deepEqual(merged.entryIds, ["u1", "a1"]);
  assert.equal(merged.items.length, 2);
  assert.deepEqual(merged.items[1], answer);
});

test("mergeWindowedHistory keeps thinking-only live rows until disk has an answer", () => {
  const thinking = { role: "assistant", content: [{ type: "thinking", thinking: "..." }] };
  const merged = mergeWindowedHistory(
    [{ role: "user", content: "hi" }, thinking],
    ["u1"],
    [{ role: "user", content: "hi" }],
    ["u1"],
  );
  assert.equal(merged.items[1], thinking);
});

test("mergeWindowedHistory ignores a stale shorter window", () => {
  const merged = mergeWindowedHistory(
    ["u", "a"],
    ["u1", "a1"],
    ["u"],
    ["u1"],
  );
  assert.deepEqual(merged.entryIds, ["u1", "a1"]);
  assert.deepEqual(merged.items, ["u", "a"]);
});

test("mergeWindowedHistory keeps already-loaded older messages on a refresh", () => {
  const merged = mergeWindowedHistory(
    ["old-1", "old-2", "new-1", "new-2"],
    ["o1", "o2", "n1", "n2"],
    ["new-1", "new-2", "new-3"],
    ["n1", "n2", "n3"],
  );
  assert.deepEqual(merged.entryIds, ["o1", "o2", "n1", "n2", "n3"]);
  assert.deepEqual(merged.items, ["old-1", "old-2", "new-1", "new-2", "new-3"]);

  const switched = mergeWindowedHistory(
    ["root", "side"],
    ["root", "side"],
    ["root", "main"],
    ["root", "main"],
  );
  assert.deepEqual(switched.entryIds, ["root", "main"]);
});

test("mergeWindowedHistory never re-appends a live row the new page already carries", () => {
  const live = (role, text) => ({ role, content: [{ type: "text", text }] });
  // Injected subagent reports arrive over SSE (no entry id) between disk-only
  // assistant rows, so the unindexed rows are not a suffix of the new page.
  const current = [
    live("user", "prompt"), live("assistant", "step1"),
    live("user", "report-1"), live("user", "report-2"),
  ];
  const currentIds = ["e-prompt", "e-step1"];
  const page = [
    live("assistant", "step1"), live("user", "report-1"),
    live("assistant", "step2"), live("user", "report-2"),
  ];
  const pageIds = ["e-step1", "e-report-1", "e-step2", "e-report-2"];

  const merged = mergeWindowedHistory(current, currentIds, page, pageIds);
  const keys = merged.items.map((item) => item.content[0].text);
  assert.deepEqual(keys, ["prompt", "step1", "report-1", "step2", "report-2"]);
  assert.equal(new Set(keys).size, keys.length, "a reply rendered twice survives every reload");

  // Same rows after the window slid past every indexed id: the page replaces
  // the prefix, and the unindexed rows must not be re-appended on top of it.
  const slid = mergeWindowedHistory(current, ["c-prompt", "c-step1"], page, pageIds);
  const slidKeys = slid.items.map((item) => item.content[0].text);
  assert.deepEqual(slidKeys, ["step1", "report-1", "step2", "report-2"]);
});

test("mergeWindowedHistory keeps live rows that disk has not stored yet", () => {
  const live = (role, text) => ({ role, content: [{ type: "text", text }] });
  const current = [live("user", "prompt"), live("assistant", "streaming answer")];
  const merged = mergeWindowedHistory(current, ["prompt"], [live("user", "prompt")], ["e-prompt"]);
  assert.deepEqual(merged.items.map((item) => item.content[0].text), ["prompt", "streaming answer"]);
});
