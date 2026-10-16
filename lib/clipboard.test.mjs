import assert from "node:assert/strict";
import test from "node:test";
import { copyText } from "./clipboard.ts";

test("copyText preserves the original directory path through the clipboard API", async (context) => {
  const cwd = "C:\\Users\\测试 用户\\pi-web";
  const writes = [];
  context.mock.getter(globalThis, "navigator", () => ({
    clipboard: { writeText: async (text) => { writes.push(text); } },
  }));
  await copyText(cwd);
  assert.deepEqual(writes, [cwd]);
});

test("copyText propagates clipboard API rejection", async (context) => {
  context.mock.getter(globalThis, "navigator", () => ({
    clipboard: { writeText: async () => { throw new Error("Permission denied"); } },
  }));
  await assert.rejects(copyText("/workspace/project"), /Permission denied/);
});

for (const outcome of [true, false, "throw"]) {
  test(`copyText fallback cleans up its textarea when copy returns ${outcome}`, async (context) => {
    const cwd = "C:\\Users\\测试 用户\\pi-web";
    const textarea = { style: {}, select() {} };
    const attached = [];
    const removed = [];
    const restoredFocus = [];
    context.mock.getter(globalThis, "navigator", () => ({}));
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        activeElement: { focus: (options) => restoredFocus.push(options) },
        createElement: () => textarea,
        body: {
          appendChild: (element) => attached.push(element),
          removeChild: (element) => removed.push(element),
        },
        execCommand: (command) => {
          assert.equal(command, "copy");
          if (outcome === "throw") throw new Error("Copy blocked");
          return outcome;
        },
      },
    });
    context.after(() => {
      if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
      else delete globalThis.document;
    });
    if (outcome === true) await copyText(cwd);
    else await assert.rejects(copyText(cwd));
    assert.equal(textarea.value, cwd);
    assert.deepEqual(attached, [textarea]);
    assert.deepEqual(removed, [textarea]);
    assert.deepEqual(restoredFocus, [{ preventScroll: true }]);
  });
}
