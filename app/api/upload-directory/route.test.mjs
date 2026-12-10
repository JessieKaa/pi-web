import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createJiti } from "jiti";

const root = mkdtempSync(join(tmpdir(), "pi-web-upload-dir-"));
const cwd = join(root, "project");
mkdirSync(cwd);
after(() => rmSync(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });
const route = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("@/lib/file-access.ts");
const { PROJECT_UPLOAD_DIR } = await jiti.import("@/lib/upload-preferences.ts");
const HOST = { Host: "localhost:30141", Origin: "http://localhost:30141" };
const url = (params) => new Request(`http://localhost:30141/api/upload-directory?${new URLSearchParams(params)}`, { headers: HOST });

allowFileRoot(root);
allowFileRoot(cwd);

test("contextual returns the open file's folder, else the project folder", async () => {
  const nested = join(cwd, "src");
  mkdirSync(nested);
  writeFileSync(join(nested, "file.ts"), "");
  const withFile = await (await route.GET(url({ cwd, mode: "contextual", file: join(nested, "file.ts") }))).json();
  assert.equal(withFile.directory, nested);
  const withoutFile = await (await route.GET(url({ cwd, mode: "contextual" }))).json();
  assert.equal(withoutFile.directory, cwd);
  const outsideRoots = await (await route.GET(url({ cwd, mode: "contextual", file: "/etc/hosts" }))).json();
  assert.equal(outsideRoots.directory, cwd, "an unreadable file falls back to the project folder");
});

test("project mode creates and returns the shared project folder", async () => {
  const response = await route.GET(url({ cwd, mode: "project" }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.directory, join(cwd, PROJECT_UPLOAD_DIR));
  assert.equal(existsSync(body.directory), true);
});

test("temp mode creates a per-project throwaway folder and allow-lists it", async () => {
  const body = await (await route.GET(url({ cwd, mode: "temp" }))).json();
  assert.ok(body.directory.startsWith(join(tmpdir(), "pi-web-uploads")), body.directory);
  assert.equal(existsSync(body.directory), true);
  // allow-listed so uploaded files stay readable through /api/files
  const { getAllowedFileRoots, isFilePathAllowed } = await jiti.import("@/lib/file-access.ts");
  assert.equal(isFilePathAllowed(body.directory, await getAllowedFileRoots()), true);
});

test("invalid input is rejected with a useful status", async () => {
  assert.equal((await route.GET(url({ cwd, mode: "nope" }))).status, 400);
  assert.equal((await route.GET(url({ mode: "project" }))).status, 400);
  assert.equal((await route.GET(url({ cwd: join(root, "missing"), mode: "project" }))).status, 400);
  assert.equal((await route.GET(url({ cwd: join(root, "missing"), mode: "project", }))).status, 400);
  assert.equal((await route.GET(url({ cwd: "/", mode: "project" }))).status, 403);
});

test("request security is enforced", async () => {
  const crossSite = new Request(`http://localhost:30141/api/upload-directory?cwd=${encodeURIComponent(cwd)}&mode=project`, {
    headers: { ...HOST, "Sec-Fetch-Site": "cross-site" },
  });
  assert.equal((await route.GET(crossSite)).status, 403);
});
