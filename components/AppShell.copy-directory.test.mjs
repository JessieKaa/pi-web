import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url);
const { enLocale } = await jiti.import("../lib/i18n/messages/en.ts");
const { zhCNLocale } = await jiti.import("../lib/i18n/messages/zh-CN.ts");

test("places a copy-directory action directly after the system prompt action", () => {
  assert.match(source, /<FileText size=\{12\}[\s\S]*?<\/button>\s*<CopyWorkingDirectoryButton/);
});

test("copies the selected session cwd with a fresh-session directory fallback", () => {
  assert.match(source, /<CopyWorkingDirectoryButton[\s\S]*?cwd=\{selectedSession\?\.cwd \?\? effectiveNewSessionCwd\}/);
  assert.match(source, /<CopyWorkingDirectoryButton[\s\S]*?contextKey=\{selectedSession\?\.id \?\? newSessionDraftKey \?\? "no-session"\}/);
  assert.match(source, /<CopyWorkingDirectoryButton[\s\S]*?mobile=\{mobile\}/);
});

test("keeps the expanded mobile actions horizontally reachable", () => {
  assert.match(source, /data-mobile-toolbar-actions="true"[\s\S]*?overflowX: "auto"/);
  assert.match(source, /const renderChatToolbarActions[\s\S]*?height: "100%", flexShrink: 0/);
});

test("provides English and Chinese copy-directory feedback", () => {
  for (const locale of [enLocale, zhCNLocale]) {
    for (const key of ["workspace.copyDirectory", "workspace.directoryCopied", "workspace.copyDirectoryFailed"]) {
      assert.equal(typeof locale.messages[key], "string", `${locale.id}: ${key}`);
      assert.ok(locale.messages[key].length > 0);
    }
  }
});
