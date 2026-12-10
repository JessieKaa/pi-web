import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { sessionReferenceProtection } = await createJiti(import.meta.url).import("./session-reference-protection.ts");

const tokenPosition = (text) => text.indexOf("[Old]");

function protectedAt(text) {
  return sessionReferenceProtection(text)[tokenPosition(text)] === 1;
}

test("plain prose is not protected", () => {
  assert.equal(protectedAt("see [Old](#session:x) for context"), false);
});

test("top-level, tilde, indented, and inline code are protected", () => {
  assert.equal(protectedAt("```\n[Old](#session:x)\n```"), true);
  assert.equal(protectedAt("~~~\n[Old](#session:x)\n~~~"), true);
  assert.equal(protectedAt("    [Old](#session:x)"), true);
  assert.equal(protectedAt("`[Old](#session:x)`"), true);
});

test("fences nested in blockquotes and list items are protected", () => {
  assert.equal(protectedAt("> ~~~\n> [Old](#session:x)\n> ~~~"), true);
  assert.equal(protectedAt("> > ```\n> > [Old](#session:x)\n> > ```"), true);
  assert.equal(protectedAt("- ```\n  [Old](#session:x)\n  ```"), true);
  assert.equal(protectedAt("1. ```md\n   [Old](#session:x)\n   ```"), true);
});

test("code protection ends with its fence", () => {
  assert.equal(protectedAt("```\ncode\n```\n[Old](#session:x)"), false);
  assert.equal(protectedAt("> ```\n> code\n> ```\n[Old](#session:x)"), false);
});
