import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { parseStarredSessionIds } = await jiti.import("./starred-sessions.ts");

test("parseStarredSessionIds keeps string ids and ignores junk", () => {
  assert.deepEqual([...parseStarredSessionIds(null)], []);
  assert.deepEqual([...parseStarredSessionIds('["one","two"]')], ["one", "two"]);
  assert.deepEqual([...parseStarredSessionIds('["ok",1,null]')], ["ok"]);
  assert.deepEqual([...parseStarredSessionIds("{")], []);
  assert.deepEqual([...parseStarredSessionIds('"nope"')], []);
});
