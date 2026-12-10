import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { findSessionReferenceQuery } = await createJiti(import.meta.url).import("./session-reference-query.ts");

const atEnd = (text) => findSessionReferenceQuery(text, text.length);

test("opens on a fresh or whitespace-preceded # token", () => {
  assert.deepEqual(atEnd("#"), { query: "", start: 0 });
  assert.deepEqual(atEnd("compare with #auth"), { query: "auth", start: 13 });
  assert.deepEqual(atEnd("line one\n#old"), { query: "old", start: 9 });
});

test("does not open mid-word, in slash commands, paths, or code", () => {
  assert.equal(atEnd("a#b"), null);
  assert.equal(atEnd("/review #topic"), null);
  assert.equal(atEnd("  /skill #topic"), null);
  assert.equal(atEnd("#src/file"), null);
  assert.equal(atEnd("#src\\file"), null);
  assert.equal(atEnd("```\n#topic"), null);
  assert.equal(atEnd("> ```\n> #topic"), null);
  assert.equal(atEnd("\\#topic"), null);
});

test("uses the caret, not the end of the draft", () => {
  const text = "#auth and later text";
  assert.deepEqual(findSessionReferenceQuery(text, 5), { query: "auth", start: 0 });
  assert.equal(findSessionReferenceQuery(text, text.length), null);
});
