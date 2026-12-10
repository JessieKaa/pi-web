import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const routeSource = await readFile(new URL("./[...path]/route.ts", import.meta.url), "utf8");
const adapterSource = await readFile(new URL("../../../src/routes/api/files/$.ts", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });

function segmentsFor(filePath) {
  return filePath.replace(/\\/g, "/").split("/").filter(Boolean);
}

function uploadRequest(directory, name, content, conflict = "error") {
  const form = new FormData();
  form.append("files", new File([content], name));
  return new Request(`http://localhost/api/files/${segmentsFor(directory).join("/")}?type=upload&conflict=${conflict}`, {
    method: "POST",
    headers: { host: "localhost" },
    body: form,
  });
}

test("files route uses standard Web request and response APIs", () => {
  assert.doesNotMatch(routeSource, /next\/server|NextRequest|NextResponse|\.nextUrl/);
  assert.match(routeSource, /Response\.json/);
  assert.match(routeSource, /new URL\(request\.url\)\.searchParams/);
});

test("TanStack files route adapts the splat to decoded path segments", () => {
  assert.match(adapterSource, /params\._splat \?\? ""\)\.split\("\/"\)/);
  assert.match(adapterSource, /postFiles\(request/);
});

test("multipart upload preserves success, conflict, and size responses", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-tanstack-upload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
  const { POST } = await jiti.import("./[...path]/route.ts");
  allowFileRoot(root);

  const context = { params: Promise.resolve({ path: segmentsFor(root) }) };
  const created = await POST(uploadRequest(root, "proof.txt", "tanstack"), context);
  assert.equal(created.status, 200);
  assert.deepEqual(await created.json(), { uploaded: ["proof.txt"], skipped: [], errors: [] });
  assert.equal(fs.readFileSync(path.join(root, "proof.txt"), "utf8"), "tanstack");

  const conflict = await POST(uploadRequest(root, "proof.txt", "replacement"), context);
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), {
    error: "One or more files already exist",
    conflicts: ["proof.txt"],
    nonReplaceable: [],
  });

  const oversized = new Request(`http://localhost/api/files/${segmentsFor(root).join("/")}?type=upload&conflict=error`, {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "multipart/form-data; boundary=x",
      "content-length": String(102 * 1024 * 1024),
    },
    body: "--x--\r\n",
  });
  const rejected = await POST(oversized, context);
  assert.equal(rejected.status, 413);
  assert.deepEqual(await rejected.json(), { error: "Uploads must total 100MB or less" });
});

test("per-file size gate accepts 50MB and rejects 50MB plus one", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-size-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
  const { POST } = await jiti.import("./[...path]/route.ts");
  allowFileRoot(root);
  const context = { params: Promise.resolve({ path: segmentsFor(root) }) };
  const requests = [uploadRequest(root, "boundary.txt", "x"), uploadRequest(root, "oversized.txt", "x")];
  let size = 50 * 1024 * 1024;
  Object.defineProperty(File.prototype, "size", { configurable: true, get: () => size });
  try {
    const accepted = await POST(requests[0], context);
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { uploaded: ["boundary.txt"], skipped: [], errors: [] });
    size++;
    const rejected = await POST(requests[1], context);
    assert.equal(rejected.status, 413);
    assert.deepEqual(await rejected.json(), { error: "Each upload must be 50MB or smaller" });
  } finally {
    delete File.prototype.size;
  }
});

test("upload undo removes only regular files and validates names and trust", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-undo-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-outside-"));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
  const { POST } = await jiti.import("./[...path]/route.ts");
  allowFileRoot(root);
  fs.writeFileSync(path.join(root, "remove.txt"), "x");
  fs.writeFileSync(path.join(outside, "target"), "safe");
  fs.mkdirSync(path.join(root, "folder"));
  fs.symlinkSync(path.join(outside, "target"), path.join(root, "link"));
  const context = { params: Promise.resolve({ path: segmentsFor(root) }) };
  const request = (names, headers = { host: "localhost" }) => new Request("http://localhost/api/files/test?type=upload-undo", {
    method: "POST", headers, body: JSON.stringify({ names }),
  });
  const response = await POST(request(["remove.txt", "missing", "folder", "link"]), context);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { removed: ["remove.txt"], skipped: ["missing", "folder", "link"] });
  assert.equal(fs.existsSync(path.join(root, "remove.txt")), false);
  assert.equal(fs.readFileSync(path.join(outside, "target"), "utf8"), "safe");
  for (const names of [[], ["../target"], ["a..b"], ["a/b"], ["a\\b"], [""], ["a\0b"], [42]]) {
    assert.equal((await POST(request(names), context)).status, 400);
  }
  assert.equal((await POST(request(["link"], { host: "localhost", origin: "https://evil.example" }), context)).status, 403);
  const missing = { params: Promise.resolve({ path: segmentsFor(path.join(root, "missing-dir")) }) };
  assert.equal((await POST(request(["file"]), missing)).status, 404);
});
