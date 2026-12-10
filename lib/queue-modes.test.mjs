import assert from "node:assert/strict";
import test from "node:test";
import { parseQueueMode, parseQueueModeUpdate, queueModesFromGlobal } from "./queue-modes.ts";

const isError = (result) => assert.equal(typeof result.error, "string");

test("parseQueueMode accepts only Pi's two queue modes", () => {
  for (const mode of ["all", "one-at-a-time"]) assert.equal(parseQueueMode(mode), mode);
  for (const value of [undefined, null, "", "ALL", "one", " all", 1, true, [], {}, new String("all")]) {
    assert.equal(parseQueueMode(value), null);
  }
});

test("updates require a plain object and at least one known field", () => {
  for (const body of [undefined, null, "all", 1, true, [], new Date(), new Map(), {}, { unknown: "all" }]) {
    isError(parseQueueModeUpdate(body));
  }
  isError(parseQueueModeUpdate(Object.create({ steeringMode: "all" })));
});

test("partial and complete updates accept both modes without mutating input", () => {
  for (const field of ["steeringMode", "followUpMode"]) {
    for (const mode of ["all", "one-at-a-time"]) {
      const body = Object.freeze({ [field]: mode });
      const result = parseQueueModeUpdate(body);
      assert.deepEqual(result, body);
      assert.notEqual(result, body);
    }
  }
  const body = Object.freeze({ steeringMode: "all", followUpMode: "one-at-a-time" });
  assert.deepEqual(parseQueueModeUpdate(body), body);
  assert.deepEqual(parseQueueModeUpdate(Object.assign(Object.create(null), body)), body);
});

test("unknown keys are ignored and never copied into the result", () => {
  const extra = Object.freeze({ malformed: [null] });
  const body = Object.freeze({ steeringMode: "all", unknown: extra, cwd: 42 });
  assert.deepEqual(parseQueueModeUpdate(body), { steeringMode: "all" });
  assert.equal(body.unknown, extra);
  assert.equal(body.cwd, 42);
});

test("any malformed known field rejects the entire update", () => {
  for (const field of ["steeringMode", "followUpMode"]) {
    const other = field === "steeringMode" ? "followUpMode" : "steeringMode";
    for (const value of [undefined, null, false, 1, [], {}, "invalid", "ALL"]) {
      const body = Object.freeze({ [field]: value, [other]: "all", unknown: true });
      isError(parseQueueModeUpdate(body));
      assert.equal(body[field], value);
    }
  }
});

test("global queue modes fall back to the Pi default and ignore invalid values", () => {
  assert.deepEqual(queueModesFromGlobal({}), { steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" });
  assert.deepEqual(queueModesFromGlobal({ steeringMode: "all", followUpMode: "one-at-a-time" }),
    { steeringMode: "all", followUpMode: "one-at-a-time" });
  assert.deepEqual(queueModesFromGlobal({ steeringMode: "bogus", followUpMode: "ALL" }),
    { steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" });
});
