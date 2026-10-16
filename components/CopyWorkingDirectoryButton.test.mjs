import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./CopyWorkingDirectoryButton.tsx", import.meta.url), "utf8");

test("invalidates pending feedback on session/path changes and unmount", () => {
  assert.match(source, /useLayoutEffect\(\(\) => \{\s*requestRef\.current \+= 1;\s*setStatus\("idle"\);\s*return \(\) => \{ requestRef\.current \+= 1; \};\s*\}, \[contextKey, cwd\]\)/);
});

test("ignores out-of-order copy completions for both success and failure", () => {
  assert.match(source, /const request = \+\+requestRef\.current/);
  assert.match(source, /await copyText\(cwd\);\s*if \(request === requestRef\.current\) setStatus\("success"\)/);
  assert.match(source, /catch \{\s*if \(request === requestRef\.current\) setStatus\("error"\)/);
});

test("cleans up the success reset timer", () => {
  assert.match(source, /if \(status !== "success"\) return;/);
  assert.match(source, /setTimeout\(\(\) => setStatus\("idle"\), 1500\)/);
  assert.match(source, /return \(\) => clearTimeout\(timer\)/);
});

test("keeps copying available with a directory and supplies accessible feedback", () => {
  assert.match(source, /disabled=\{!cwd\}/);
  assert.doesNotMatch(source, /isStreaming|isReadOnly/);
  assert.match(source, /aria-label=\{label\}/);
  assert.match(source, /role="status" aria-live="polite">\{feedback\}/);
  assert.match(source, /width: mobile \? 44 : 36/);
  assert.match(source, /data-mobile-toolbar-action=\{mobile \? "copy-directory" : undefined\}/);
});
