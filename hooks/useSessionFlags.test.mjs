import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const hook = await readFile(new URL("./useSessionFlags.ts", import.meta.url), "utf8");
const shell = await readFile(new URL("../components/AppShell.tsx", import.meta.url), "utf8");
const sidebar = await readFile(new URL("../components/CodexSidebar.tsx", import.meta.url), "utf8");
const settings = await readFile(new URL("../components/SettingsPage.tsx", import.meta.url), "utf8");

test("flags load from the server and follow the shared endpoint", () => {
  assert.match(hook, /fetch\("\/api\/session-flags", \{ cache: "no-store" \}\)/);
  assert.match(hook, /method: "PUT"/);
  assert.match(hook, /body: JSON\.stringify\(\{ kind, ids, value \}\)/);
});

test("browser-local leftovers migrate once and are removed", () => {
  assert.match(hook, /pi-web:starred-session-ids/);
  assert.match(hook, /pi-web:archived-session-ids/);
  assert.match(hook, /pi-web:pinned-recent-session-ids/);
  assert.match(hook, /window\.localStorage\.removeItem\(LEGACY_KEYS\[kind\]\)/);
  assert.match(hook, /migratedRef\.current = true/);
});

test("another browser's change is picked up when this one returns", () => {
  assert.match(hook, /window\.addEventListener\("focus", sync\)/);
  assert.match(hook, /window\.addEventListener\("online", sync\)/);
  assert.match(hook, /document\.addEventListener\("visibilitychange", onVisibility\)/);
});

test("a failed write reverts to the server state", () => {
  assert.match(hook, /setError\("sessionFlags\.saveFailed"\)/);
  assert.match(hook, /await refresh\(\)/);
});

test("the sidebar and settings read the flags from props, not localStorage", () => {
  assert.match(shell, /const sessionFlags = useSessionFlags\(\)/);
  assert.match(shell, /starredIds=\{sessionFlags\.starred\}/);
  assert.match(shell, /archivedIds=\{sessionFlags\.archived\}/);
  assert.match(shell, /pinnedRecentIds=\{sessionFlags\.pinnedRecent\}/);
  assert.match(shell, /onRestoreArchivedSession=\{\(id\) => sessionFlags\.setArchived\(id, false\)\}/);
  // Other sidebar preferences stay browser-local; the three shared flags do not.
  assert.doesNotMatch(sidebar, /pi-web:starred-session-ids|pi-web:archived-session-ids|pi-web:pinned-recent-session-ids/);
  assert.doesNotMatch(sidebar, /readStarredSessionIds|writeStarredSessionIds|readArchivedSessionIds|writeArchivedSessionIds/);
  assert.doesNotMatch(settings, /archived-sessions/);
});
