import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const { sessionReferenceTranscript } = await createJiti(import.meta.url).import("./session-reference.ts");

test("preserves role ordering, skips system/thinking/images, and summarizes tools", () => {
  const result = sessionReferenceTranscript([
    { role: "system", content: "secret system" },
    { role: "user", content: [{ type: "text", text: "question" }, { type: "image" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "secret thinking" }, { type: "text", text: "answer" }, { type: "toolCall", name: "read", arguments: { path: "file" } }] },
    { role: "toolResult", content: [{ type: "text", text: "result" }] },
    { role: "assistant", content: [{ type: "toolCall", toolName: "bash", input: { command: "pwd" } }, { type: "text", text: "done" }] },
  ], 20_000);
  assert.deepEqual(result, {
    text: 'user: question\n\nassistant: answer\n- tool read: {"path":"file"}\n\ntoolResult: result\n\nassistant: - tool bash: {"command":"pwd"}\ndone',
    messages: 4, omitted: 0,
  });
});

test("caps tool arguments at 200 and tool result text at 300 characters", () => {
  const result = sessionReferenceTranscript([
    { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { text: "a".repeat(400) } }] },
    { role: "toolResult", content: "b".repeat(500) },
  ], 20_000);
  assert.equal(result.text.split("- tool read: ")[1].split("\n\n")[0].length, 200);
  assert.equal(result.text.split("toolResult: ")[1].length, 300);
});

test("retains the first two messages and latest suffix with a middle omission marker/counts", () => {
  const messages = Array.from({ length: 20 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `message-${index}: ${"x".repeat(80)}` }));
  const result = sessionReferenceTranscript(messages, 700);
  assert.ok(result.text.length <= 700);
  assert.ok(result.text.startsWith("user: message-0"));
  assert.ok(result.text.includes("assistant: message-1:"));
  assert.ok(result.text.includes("assistant: message-19:"));
  assert.ok(result.omitted > 0);
  assert.equal(result.messages + result.omitted, 20);
  assert.ok(result.text.includes(`[... ${result.omitted} earlier messages omitted ...]`));
  assert.ok(result.text.indexOf("omitted") > result.text.indexOf("message-1:"));
  assert.ok(result.text.indexOf("omitted") < result.text.indexOf("message-19:"));
});

test("bounds oversized opening and ending messages and tiny budgets", () => {
  const messages = Array.from({ length: 6 }, (_, index) => ({ role: "user", content: `${index}: ${"x".repeat(5000)}` }));
  const result = sessionReferenceTranscript(messages, 1000);
  assert.match(result.text, /^user: 0:/);
  assert.match(result.text, /user: 1:/);
  assert.match(result.text, /user: 5:/);
  assert.equal(result.messages, 3);
  assert.equal(result.omitted, 3);
  for (const cap of [0, 1, 5, 50, 100]) {
    const bounded = sessionReferenceTranscript(messages, cap);
    assert.ok(bounded.text.length <= cap);
    assert.equal(bounded.messages + bounded.omitted, messages.length);
  }
  assert.deepEqual(sessionReferenceTranscript([], 100), { text: "", messages: 0, omitted: 0 });
});

test("a truncated message says how much text was lost", () => {
  const result = sessionReferenceTranscript([{ role: "user", content: "x".repeat(5000) }], 1000);
  assert.ok(result.text.length <= 1000, `stays within the cap (${result.text.length})`);
  assert.match(result.text, /\[\.\.\. \d+ chars truncated \.\.\.\]/);
  assert.equal(result.messages, 1);
  assert.equal(result.omitted, 0);
});
