import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { uploadFilesToDirectory, undoUploadedFiles, resolveUploadDirectory } =
  await createJiti(import.meta.url, { tsconfigPaths: true }).import("./attachment-upload.ts");

const MB = 1024 * 1024;
// File#size is a getter; a stub keeps the size explicit without allocating MBs.
const file = (name, size = 1024) => ({ name, size, type: "" });

function stubFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => handler(String(url), init);
  return () => { globalThis.fetch = original; };
}
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});

test("a plain upload reports the written paths", async () => {
  const calls = [];
  const restore = stubFetch((url, init) => {
    calls.push({ url, method: init?.method });
    return json({ uploaded: ["plan.md"] });
  });
  try {
    const result = await uploadFilesToDirectory([file("plan.md")], "/repo/docs");
    assert.deepEqual(result.reports, []);
    assert.equal(result.aborted, false);
    assert.deepEqual(result.uploaded.map((item) => item.path), ["/repo/docs/plan.md"]);
    assert.match(calls[0].url, /\/api\/files\/repo\/docs\?type=upload&conflict=error$/);
    assert.equal(calls[0].method, "POST");
  } finally { restore(); }
});

test("a 409 asks once and re-sends only the replaceable files", async () => {
  const bodies = [];
  let asked = null;
  const restore = stubFetch((url, init) => {
    bodies.push(url);
    if (url.includes("conflict=overwrite")) return json({ uploaded: ["a.md"] });
    return json({ error: "exists", conflicts: ["a.md", "b.md"], nonReplaceable: ["b.md"] }, 409);
  });
  try {
    const result = await uploadFilesToDirectory([file("a.md"), file("b.md")], "/repo", {
      confirmReplace: async (conflicts, nonReplaceable) => {
        asked = { conflicts, nonReplaceable };
        return true;
      },
    });
    assert.deepEqual(asked, { conflicts: ["a.md", "b.md"], nonReplaceable: ["b.md"] });
    assert.deepEqual(result.uploaded.map((item) => item.name), ["a.md"]);
    assert.deepEqual(result.reports, ["Not replaceable: b.md"]);
    assert.equal(bodies.length, 2);
  } finally { restore(); }
});

test("declining the replace prompt uploads nothing", async () => {
  const restore = stubFetch(() => json({ error: "exists", conflicts: ["a.md"] }, 409));
  try {
    const result = await uploadFilesToDirectory([file("a.md")], "/repo", {
      confirmReplace: async () => false,
    });
    assert.equal(result.aborted, true);
    assert.deepEqual(result.uploaded, []);
  } finally { restore(); }
});

test("oversized files never reach the server", async () => {
  let called = false;
  const restore = stubFetch(() => { called = true; return json({}); });
  try {
    const result = await uploadFilesToDirectory([file("big.zip", 50 * MB + 1)], "/repo");
    assert.equal(called, false);
    assert.deepEqual(result.uploaded, []);
    assert.match(result.reports[0], /50MB limit/);
  } finally { restore(); }
});

test("a server error is reported, not thrown", async () => {
  const restore = stubFetch(() => json({ error: "Access denied" }, 403));
  try {
    const result = await uploadFilesToDirectory([file("a.md")], "/repo");
    assert.deepEqual(result.reports, ["Access denied"]);
    assert.deepEqual(result.uploaded, []);
  } finally { restore(); }
});

test("undo only deletes the names it was given", async () => {
  const seen = [];
  const restore = stubFetch((url, init) => {
    seen.push({ url, body: init?.body });
    return json({ removed: ["a.md"], skipped: ["b.md"] });
  });
  try {
    const result = await undoUploadedFiles("/repo/docs", ["a.md", "b.md"]);
    assert.deepEqual(result.removed, ["a.md"]);
    assert.deepEqual(result.reports, ["Not removed: b.md"]);
    assert.match(seen[0].url, /type=upload-undo$/);
    assert.deepEqual(JSON.parse(seen[0].body), { names: ["a.md", "b.md"] });
  } finally { restore(); }
});

test("the upload directory comes from the server", async () => {
  const restore = stubFetch(() => json({ directory: "/tmp/pi-web-uploads/repo-abc" }));
  try {
    assert.deepEqual(await resolveUploadDirectory({ cwd: "/repo", mode: "temp" }), {
      directory: "/tmp/pi-web-uploads/repo-abc",
    });
  } finally { restore(); }
  const failing = stubFetch(() => json({ error: "mode must be contextual, project, or temp" }, 400));
  try {
    assert.deepEqual(await resolveUploadDirectory({ cwd: "/repo", mode: "temp" }), {
      error: "mode must be contextual, project, or temp",
    });
  } finally { failing(); }
});
