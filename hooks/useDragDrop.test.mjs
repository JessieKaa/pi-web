import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./useDragDrop.ts", import.meta.url), "utf8");

test("the composer drop zone accepts every dropped file, not only images", () => {
  // Attachments are split later (images inline, the rest uploaded and @-referenced).
  assert.match(source, /function hasDroppableFiles\(event: React\.DragEvent\): boolean \{\s*return Array\.from\(event\.dataTransfer\.items\)\.some\(\(item\) => item\.kind === "file"\);/);
  assert.equal(source.match(/hasDroppableFiles\(e\)/g)?.length, 2, "dragenter and dragover both gate on it");
  assert.doesNotMatch(source, /item\.type\.startsWith\("image\/"\)/);
});
