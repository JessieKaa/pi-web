import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const lock = JSON.parse(await readFile(new URL("package-lock.json", root), "utf8"));
const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8"));

// These minimums cover the advisories reviewed for the first security-update
// batch. Check every locked copy, including packages brought in by dev tools
// whose code is bundled into file preview and browser rendering features.
const minimums = {
  "@tanstack/react-start": "1.168.60", // GHSA-qx66-fv34-fjm8
  "@tanstack/start-server-core": "1.169.39",
  seroval: "1.6.11",
  "seroval-plugins": "1.6.11",
  dompurify: "3.5.1", // SAFE_FOR_TEMPLATES bypass; mermaid's ^3.4.17 range allows it
  "@xmldom/xmldom": "0.8.15",
  vite: "8.2.4",
};

function assertMinimum(version, minimum, label) {
  assert.match(version, /^\d+\.\d+\.\d+$/, `${label}: expected a stable release`);
  const actual = version.split(".").map(Number);
  const required = minimum.split(".").map(Number);
  const firstDifference = actual.findIndex((part, index) => part !== required[index]);
  assert.ok(firstDifference === -1 || actual[firstDifference] > required[firstDifference],
    `${label}: ${version} is below the reviewed security minimum ${minimum}`);
}

async function assertPatchedCopies(name, minimumFor) {
  const copies = Object.entries(lock.packages).filter(([path]) => path.endsWith(`node_modules/${name}`));
  assert.ok(copies.length > 0, `${name} must be present in the lockfile`);
  for (const [path, entry] of copies) {
    assertMinimum(entry.version, minimumFor(entry.version), path);
    const installed = JSON.parse(await readFile(new URL(`${path}/package.json`, root), "utf8"));
    assert.equal(installed.version, entry.version, `${path}: run npm ci to match the reviewed lockfile`);
  }
}

test("security-sensitive rendering and framework dependencies stay patched", async (t) => {
  for (const [name, minimum] of Object.entries(minimums)) {
    await t.test(name, () => assertPatchedCopies(name, () => minimum));
  }
});

test("the root lock removes the SDK shrinkwrap marker and pins patched Undici", async () => {
  // npm 10 re-inflates a published SDK shrinkwrap and bypasses overrides when this
  // registry metadata flag is present. Pi 1.9.0 no longer publishes one, so the marker
  // must stay absent and every copy must resolve to the reviewed direct pin.
  assert.equal(lock.packages["node_modules/@earendil-works/pi-coding-agent"].hasShrinkwrap, undefined);
  // The override repeats the direct pin instead of referencing it with `$undici`: npm
  // 10.9.4 cannot resolve that reference for the `undici` peer edge of `openai`, which
  // the SDK depends on. Keep both values equal so the reviewed version stays single-sourced.
  assert.equal(manifest.overrides.undici, manifest.dependencies.undici);
  await assertPatchedCopies("undici", () => "8.12.3");
  for (const name of ["pi-coding-agent", "pi-agent-core", "pi-ai", "pi-tui"]) {
    const key = `@earendil-works/${name}`;
    const copies = Object.entries(lock.packages).filter(([path]) => path.endsWith(`node_modules/${key}`));
    for (const [path, entry] of copies) {
      assert.equal(entry.version, manifest.dependencies[key], `${path}: security updates must preserve the selected SDK version`);
    }
  }
});

test("all YAML parser copies include the merge-source resource-limit fixes", async () => {
  await assertPatchedCopies("js-yaml", (version) => {
    if (version.startsWith("4.")) return "4.3.2";
    return "5.5.0";
  });
});
