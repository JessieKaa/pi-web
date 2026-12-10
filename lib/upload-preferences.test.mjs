import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { parseUploadDestination, readUploadDestination, writeUploadDestination, UPLOAD_DESTINATIONS, PROJECT_UPLOAD_DIR } =
  await createJiti(import.meta.url).import("./upload-preferences.ts");

test("only the three known destinations parse", () => {
  for (const value of UPLOAD_DESTINATIONS) assert.equal(parseUploadDestination(value), value);
  for (const value of [null, undefined, "", "context", "TEMP", 1, {}]) assert.equal(parseUploadDestination(value), null);
});

test("the SSR default is temp", () => {
  assert.equal(readUploadDestination(), "temp");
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
    assert.equal(readUploadDestination(), "temp");
    writeUploadDestination("contextual");
    assert.equal(store.get("pi-web:upload-destination"), "contextual");
    assert.equal(readUploadDestination(), "contextual");
    store.set("pi-web:upload-destination", "nonsense");
    assert.equal(readUploadDestination(), "temp");
    globalThis.window.localStorage.getItem = () => { throw new Error("blocked"); };
    assert.equal(readUploadDestination(), "temp");
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});
