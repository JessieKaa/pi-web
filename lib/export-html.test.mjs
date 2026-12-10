import assert from "node:assert/strict";
import test from "node:test";

import { patchExportHtml } from "./export-html.ts";

// The recursive bodies pi-coding-agent used to inline into exported sessions.
// Pi 1.9.0 replaced them with explicit stacks; these fixtures model the old
// template so the compatibility patch keeps being exercised.
const RECURSIVE_SORT_CHILDREN = `        function sortChildren(node) {
          node.children.sort((a, b) =>
            new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime()
          );
          node.children.forEach(sortChildren);
        }`;

test("an export without the recursive helpers is served unchanged", () => {
  const html = `<html><body><script>
        function walk(tree) {
          const stack = [...tree];
          while (stack.length > 0) {
            const node = stack.pop();
            stack.push(...node.children);
          }
        }
</script></body></html>`;

  assert.equal(patchExportHtml(html), html);
});

test("the old recursive sortChildren is replaced with an iterative walk", () => {
  const html = `<html><body><script>\n${RECURSIVE_SORT_CHILDREN}\n</script></body></html>`;

  const patched = patchExportHtml(html);

  assert.equal(patched.includes("node.children.forEach(sortChildren)"), false);
  assert.equal(patched.includes("function sortChildren(root)"), true);
  assert.equal(patched.includes("const stack = [root];"), true);
});

test("CRLF exports match the LF patch bodies", () => {
  const html = `<html><body><script>\n${RECURSIVE_SORT_CHILDREN}\n</script></body></html>`
    .replace(/\n/g, "\r\n");

  const patched = patchExportHtml(html);

  assert.equal(patched.includes("node.children.forEach(sortChildren)"), false);
  assert.equal(patched.includes("function sortChildren(root)"), true);
});

test("an ambiguous match skips the patch instead of failing the download", () => {
  const html = `<html><body><script>\n${RECURSIVE_SORT_CHILDREN}\n${RECURSIVE_SORT_CHILDREN}\n</script></body></html>`;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(" "));
  let patched;
  try {
    patched = patchExportHtml(html);
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(patched, html);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /sortChildren matched 2 times/);
});
