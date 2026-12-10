import assert from "node:assert/strict";
import test from "node:test";
import { formatSamplingParams, parseSamplingParamsDraft } from "./model-sampling-params.ts";

const invalidMessage = "Enter a JSON object with non-empty keys and only string, finite number, or boolean values.";

test("empty sampling parameter drafts remove the field", () => {
  assert.equal(formatSamplingParams(undefined), "");
  for (const text of ["", " ", "\n\t  \r\n"]) {
    assert.deepEqual(parseSamplingParamsDraft(text), { ok: true, value: undefined });
  }
});

test("flat sampling parameters round-trip as two-space JSON without mutation", () => {
  const value = Object.freeze({ service_tier: "priority", temperature: 0.25, seed: 0, stream: false });
  const text = '{\n  "service_tier": "priority",\n  "temperature": 0.25,\n  "seed": 0,\n  "stream": false\n}';
  assert.equal(formatSamplingParams(value), text);
  assert.deepEqual(parseSamplingParamsDraft(text), { ok: true, value });
  assert.deepEqual(parseSamplingParamsDraft("{}"), { ok: true, value: {} });
  assert.equal(formatSamplingParams(null), "null");
});

test("unicode, whitespace, special keys, and secrets survive formatting and parsing", () => {
  const value = JSON.parse('{"语言":"你好 🌍","token":"sk-secret-\\\"quoted\\\"-\\\\-雪"," spaced key ":"  keep\\n\\t  ","__proto__":"ordinary parameter"}');
  const before = structuredClone(value);
  const formatted = formatSamplingParams(value);
  assert.ok(formatted.includes("你好 🌍"));
  assert.ok(formatted.includes("sk-secret-"));
  assert.deepEqual(parseSamplingParamsDraft(formatted), { ok: true, value: before });
  assert.deepEqual(value, before);
  assert.equal(Object.getPrototypeOf(parseSamplingParamsDraft(formatted).value), Object.prototype);
});

test("non-object JSON is rejected", () => {
  for (const text of ['"text"', "1", "true", "false", "null", "[]", '["param"]']) {
    assert.deepEqual(parseSamplingParamsDraft(text), { ok: false, error: invalidMessage });
  }
});

test("null, arrays, and nested objects are rejected as parameter values", () => {
  for (const text of ['{"param":null}', '{"param":[]}', '{"param":[1]}', '{"param":{}}', '{"param":{"nested":true}}']) {
    assert.deepEqual(parseSamplingParamsDraft(text), { ok: false, error: invalidMessage });
  }
});

test("invalid JSON and non-finite numeric values are rejected without leaking draft content", () => {
  assert.equal(JSON.parse("1e999"), Infinity);
  for (const text of ['{"param":1e999}', '{"param":-1e999}', '{"param":NaN}', '{"param":Infinity}', '{"token":"sk-secret-do-not-leak",}']) {
    assert.deepEqual(parseSamplingParamsDraft(text), { ok: false, error: invalidMessage });
  }
});

test("empty and whitespace-only parameter keys are rejected", () => {
  for (const text of ['{"":"value"}', '{"   ":true}', '{"\\t\\n":0}']) {
    assert.deepEqual(parseSamplingParamsDraft(text), { ok: false, error: invalidMessage });
  }
});
