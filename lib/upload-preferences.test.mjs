import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { parseUploadDestination, readUploadDestination, writeUploadDestination, UPLOAD_DESTINATIONS, PROJECT_UPLOAD_DIR } =
  await createJiti(import.meta.url).import("./upload-preferences.ts");

test("only the three known destinations parse", () => {
  for (const value of UPLOAD_DESTINATIONS) assert.equal(parseUploadDestination(value), value);
  for (const value of [null, undefined, "", "context", "TEMP", 1, {}]) assert.equal(parseUploadDestination(value), null);
});

test("the browser default keeps the historical contextual behavior", () => {
  assert.equal(readUploadDestination(), "contextual");
  assert.equal(PROJECT_UPLOAD_DIR, ".pi-web-uploads");
});

test("the choice round-trips through localStorage and rejects garbage", () => {
  const store = new Map();
  const previous = globalThis.window;
  globalThis.window = { localStorage: {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
  } };
  try {
    writeUploadDestination("temp");
    assert.equal(store.get("pi-web:upload-destination"), "temp");
    assert.equal(readUploadDestination(), "temp");
    store.set("pi-web:upload-destination", "nonsense");
    assert.equal(readUploadDestination(), "contextual");
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});
