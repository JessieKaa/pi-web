import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { referenceTitle, sessionReferenceToken, withSessionReferences, canAddSessionReference, isReferenceableSession, MAX_SESSION_REFERENCES } = await jiti.import("./session-reference-target.ts");
const target = { id: "12345678-1234-1234-1234-123456789abc", title: "  [Old] `chat`\n\t title  " };

test("sanitizes brackets, backticks and whitespace and falls back to a short id", () => {
  assert.equal(referenceTitle(target), "Old chat title");
  assert.equal(sessionReferenceToken(target), `[Old chat title](#session:${target.id})`);
  assert.equal(referenceTitle({ ...target, title: "[]`\n " }), "12345678");
});

test("appends one token per line after a blank line, except bare slash commands", () => {
  const token = sessionReferenceToken(target);
  assert.equal(withSessionReferences("hello", [target]), `hello\n\n${token}`);
  assert.equal(withSessionReferences("/review", [target]), `/review ${token}`);
  assert.equal(withSessionReferences("/review code", [target]), `/review code\n\n${token}`);
  assert.equal(withSessionReferences("", [target]), token);
  assert.equal(withSessionReferences("unchanged  ", []), "unchanged  ");
  assert.equal(withSessionReferences("\nhello\n", [target]), `\nhello\n\n${token}`);
});

test("deduplicates case-insensitive ids and caps references at eight", () => {
  const targets = Array.from({ length: 10 }, (_, i) => ({ ...target, id: `${i}2345678-1234-1234-1234-123456789abc` }));
  assert.equal(MAX_SESSION_REFERENCES, 8);
  assert.equal(canAddSessionReference([target], target.id.toUpperCase()), false);
  assert.equal(canAddSessionReference(targets.slice(0, 8), "new"), false);
  assert.equal(canAddSessionReference([], target.id), true);
  const text = withSessionReferences("body", [target, { ...target, id: target.id.toUpperCase() }, ...targets]);
  assert.equal((text.match(/#session:/g) ?? []).length, 8);
  assert.match(text, /body\n\n/);
  assert.equal(text.split("\n").length, 10);
});

test("subagent sessions are never offered as references", () => {
  assert.equal(isReferenceableSession({ sessionRole: "primary" }), true);
  assert.equal(isReferenceableSession({}), true, "older sessions carry no role");
  assert.equal(isReferenceableSession({ sessionRole: "fork" }), true);
  assert.equal(isReferenceableSession({ sessionRole: "subagent" }), false);
});
