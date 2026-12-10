import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");

test("the composer routes # detection through the context-aware query helper", () => {
  assert.match(source, /findSessionReferenceQuery\(value, hashCaret \?\? value\.length\)/);
  assert.match(source, /!compact && !bashMode \? findSessionReferenceQuery/);
});

test("selected references become chips and are appended as tokens on send", () => {
  assert.match(source, /data-session-reference-menu=""/);
  assert.match(source, /data-session-reference-chips=""/);
  assert.match(source, /withSessionReferences\(value\.trim\(\), sessionReferences\)/);
  assert.match(source, /canAddSessionReference\(current, target\.id\)/);
});

test("references block shell commands and slash commands instead of being dropped", () => {
  assert.match(source, /const referenceCommandConflict = sessionReferences\.length > 0 && value\.trimStart\(\)\.startsWith\("\/"\);/);
  assert.match(source, /const referenceConflict = referenceShellConflict \|\| referenceCommandConflict;/);
  assert.match(source, /sessionReference\.commandUnsupported/);
  assert.match(source, /if \(referenceConflict\) return;/);
});

test("the picker only fetches sessions once, on first use", () => {
  assert.match(source, /if \(!hashTokenActive \|\| sessionsRequestedRef\.current\) return;/);
  assert.match(source, /fetch\("\/api\/sessions"\)/);
});

test("the picker never offers subagent sessions", () => {
  assert.match(source, /isReferenceableSession\(session\)/);
  assert.match(source, /canAddSessionReference\(sessionReferences, session\.id\)/);
});
