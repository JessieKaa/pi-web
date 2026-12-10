import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const { splitSessionReferenceSegments } = await createJiti(import.meta.url).import("./session-reference-block.ts");
const id = "12345678-1234-1234-1234-123456789abc";
const open = `<session-reference title="Old &amp; &lt;chat&gt; &quot;quoted&quot; &apos;one&apos;" id="${id}" path="/tmp/chat.jsonl" cwd="/tmp" modified="today" messages="4" omitted="2">`;
const block = `${open}\nuser: question\n</session-reference>`;

test("parses a simple attributed block with XML decoding", () => {
  assert.deepEqual(splitSessionReferenceSegments(block), [{
    kind: "reference", title: `Old & <chat> "quoted" 'one'`, id, path: "/tmp/chat.jsonl", cwd: "/tmp", modified: "today", messages: 4, omitted: 2, body: "user: question",
  }]);
});

test("keeps nested blocks inside one outer reference by counting depth", () => {
  const nested = `${open}\nstart\n${block}\nend\n</session-reference>`;
  const result = splitSessionReferenceSegments(nested);
  assert.equal(result.length, 1);
  assert.equal(result[0].body, `start\n${block}\nend`);
});

test("ignores bare prose tags, malformed attributes, invalid ids and unclosed blocks", () => {
  for (const text of ["Discuss <session-reference> as a tag </session-reference>.", "<session-reference some prose>body</session-reference>", `<session-reference title="Title" id="not-a-uuid">body</session-reference>`, `${open}\nunfinished`, `<session-reference title="x" id="${id}" unexpected>body</session-reference>`]) {
    assert.deepEqual(splitSessionReferenceSegments(text), [{ kind: "text", text }]);
  }
});

test("preserves surrounding text and multiple blocks", () => {
  const result = splitSessionReferenceSegments(`before\n${block}\nafter\n${block}\nend`);
  assert.deepEqual(result.map((segment) => segment.kind), ["text", "reference", "text", "reference", "text"]);
  assert.equal(result[0].text, "before\n");
  assert.equal(result[2].text, "\nafter\n");
  assert.equal(result[4].text, "\nend");
});

test("quoted unclosed code fences do not swallow closing tags or following references", () => {
  const quotedCode = `${open}\nuser: example\n\`\`\`ts\nconst x = 1;\n</session-reference>`;
  const segments = splitSessionReferenceSegments(`${quotedCode}\nAfter\n${block}`);
  assert.deepEqual(segments.map((segment) => segment.kind), ["reference", "text", "reference"]);
  assert.match(segments[0].body, /const x = 1;/);
  assert.equal(segments[1].text, "\nAfter\n");
});

test("does not fold examples in code or escaped tags", () => {
  for (const text of [`\`\`\`xml\n${block}\n\`\`\``, `\`${open}example</session-reference>\``, `\\${block}`, `    ${open}\n    example\n    </session-reference>`]) {
    assert.deepEqual(splitSessionReferenceSegments(text), [{ kind: "text", text }]);
  }
});
