import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const appShellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const permissionSource = await readFile(new URL("./ExtensionPermissionBar.tsx", import.meta.url), "utf8");
const styles = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");

test("standard extension requests use the session-scoped permission bar", () => {
  assert.match(source, /<ExtensionPermissionBar[\s\S]*?request=\{extensionDialog\}/);
  assert.doesNotMatch(source, /function ExtensionDialog\(/);
  assert.match(appShellSource, /key=\{`\$\{sessionKey\}:\$\{selectedSession\?\.id \?\? newSessionDraftKey \?\? "new"\}`\}/);
  assert.match(permissionSource, /role="alertdialog"/);
  assert.match(permissionSource, /aria-modal="false"/);
  assert.doesNotMatch(permissionSource, /createPortal/);
  assert.doesNotMatch(permissionSource, /showModal/);
});

test("request responses preserve existing protocol payloads", () => {
  assert.match(permissionSource, /respond\(\{ confirmed: true \}\)/);
  assert.match(permissionSource, /respond\(\{ value \}\)/);
  assert.match(permissionSource, /respond\(\{ value: option \}\)/);
  assert.match(permissionSource, /respond\(\{ cancelled: true \}\)/);
});

test("input and editor keyboard contracts stay intact", () => {
  assert.match(permissionSource, /request\.method === "input"[\s\S]*?event\.key === "Enter"[\s\S]*?submitValue\(\)/);
  assert.match(permissionSource, /request\.method === "editor"[\s\S]*?\(event\.metaKey \|\| event\.ctrlKey\) && event\.key === "Enter"[\s\S]*?submitValue\(\)/);
});

test("inline permission Escape cancels the focused request once", () => {
  assert.match(permissionSource, /event\.key === "Escape"[\s\S]*?respond\(\{ cancelled: true \}\)/);
  assert.match(permissionSource, /cancelledRef\.current/);
});

test("select options are vertical rows in a bounded chat card", () => {
  assert.match(permissionSource, /className="codex-inline-permission-options"/);
  assert.match(permissionSource, /className="codex-inline-permission-option"/);
  assert.match(permissionSource, /className="codex-inline-permission-option-key"/);
  assert.match(styles, /\.codex-inline-permission\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?max-width:\s*640px;/);
  assert.match(styles, /\.codex-inline-permission-options\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0, 1fr\);/);
  assert.match(styles, /\.codex-inline-permission-option\s*\{[\s\S]*?min-height:\s*34px;/);
});

test("select options answer the numbered key chips", () => {
  assert.match(permissionSource, /\/\^\[1-9\]\$\//);
  assert.match(permissionSource, /request\.options\[Number\(event\.key\) - 1\]/);
  assert.match(permissionSource, /respond\(\{ value: option \}\)/);
});

test("custom terminal UI uses the terminal shell and preserves Ctrl+C close", () => {
  assert.match(source, /<DialogShell[\s\S]*?size="terminal"[\s\S]*?onClose=\{\(\) => onInput\(request, "\\x03"\)\}/);
  assert.match(source, /event\.key === "Escape"[\s\S]*?onInput\(request, "\\x03"\)/);
  assert.match(source, /toTerminalKeyData\(event\)/);
  assert.match(source, /asBracketedPaste\(text\)/);
});
