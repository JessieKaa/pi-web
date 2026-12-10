import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const {
  applySessionFlagChange, normalizeSessionFlagIds, normalizeSessionFlags,
  parseSessionFlagChange, readSessionFlags, writeSessionFlags, getSessionFlagsPath,
} = await jiti.import("./session-flags.ts");

const dir = mkdtempSync(join(tmpdir(), "pi-web-flags-"));
const flagsPath = join(dir, "pi-web-ui-state.json");
test.after?.(() => rmSync(dir, { recursive: true, force: true }));

test("ids are trimmed, de-duplicated, and sorted", () => {
  assert.deepEqual(normalizeSessionFlagIds([" b", "a", "a ", "", 3, null]), ["a", "b"]);
  assert.deepEqual(normalizeSessionFlagIds("nope"), []);
});

test("a missing or corrupt file reads as empty flags", () => {
  assert.deepEqual(readSessionFlags(join(dir, "missing.json")), { starred: [], archived: [], pinnedRecent: [] });
  writeSessionFlags({ starred: "nope", archived: [1, 2], pinnedRecent: null }, flagsPath);
  assert.deepEqual(readSessionFlags(flagsPath), { starred: [], archived: [], pinnedRecent: [] });
});

test("a change adds and removes under the file lock", async () => {
  writeSessionFlags({}, flagsPath);
  await applySessionFlagChange({ kind: "starred", ids: ["a", "b"], value: true }, flagsPath);
  await applySessionFlagChange({ kind: "archived", ids: ["c"], value: true }, flagsPath);
  await applySessionFlagChange({ kind: "pinnedRecent", ids: ["d"], value: true }, flagsPath);
  await applySessionFlagChange({ kind: "starred", ids: ["a"], value: false }, flagsPath);
  const flags = readSessionFlags(flagsPath);
  assert.deepEqual(flags, { starred: ["b"], archived: ["c"], pinnedRecent: ["d"] });
  // Removing an absent id is a no-op, not an error.
  await applySessionFlagChange({ kind: "starred", ids: ["zzz"], value: false }, flagsPath);
  assert.deepEqual(readSessionFlags(flagsPath).starred, ["b"]);
});

test("the route path lives next to the project registry", () => {
  assert.match(getSessionFlagsPath("/agent"), /pi-web-ui-state\.json$/);
});

test("only well-formed changes pass validation", () => {
  assert.deepEqual(parseSessionFlagChange({ kind: "starred", ids: ["a"], value: true }),
    { kind: "starred", ids: ["a"], value: true });
  assert.deepEqual(parseSessionFlagChange({ kind: "archived", ids: "a", value: false }),
    { kind: "archived", ids: ["a"], value: false });
  for (const body of [null, [], "x", {}, { kind: "nope", ids: ["a"], value: true },
    { kind: "starred", ids: [], value: true }, { kind: "starred", ids: ["a"] },
    { kind: "starred", ids: ["a"], value: "yes" }]) {
    assert.equal(typeof parseSessionFlagChange(body).error, "string", JSON.stringify(body));
  }
});

test("the written file keeps the versioned shape", () => {
  writeSessionFlags({ starred: ["x"] }, flagsPath);
  const raw = JSON.parse(readFileSync(flagsPath, "utf8"));
  assert.equal(raw.version, 1);
  assert.deepEqual(raw.sessionFlags.starred, ["x"]);
  assert.deepEqual(normalizeSessionFlags(raw.sessionFlags), { starred: ["x"], archived: [], pinnedRecent: [] });
});
