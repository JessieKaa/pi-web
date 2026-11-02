import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { assertInstalledUndici } from "../scripts/assert-installed-undici.mjs";

function fixture(t, { rootVersion = "8.12.3", nestedVersion, expected = "8.12.3", nestedSdk = false } = {}) {
  const consumer = mkdtempSync(join(tmpdir(), "pi-installed-undici-test-"));
  t.after(() => rmSync(consumer, { recursive: true, force: true }));
  const installed = join(consumer, "node_modules", "@agegr", "pi-web");
  const sdk = join(nestedSdk ? installed : consumer, "node_modules", "@earendil-works", "pi-coding-agent");
  function pkg(dir, body) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(body));
  }
  pkg(installed, { name: "@agegr/pi-web", dependencies: { undici: expected } });
  pkg(sdk, {
    name: "@earendil-works/pi-coding-agent",
    type: "module",
    exports: { ".": { import: "./index.js" } },
  });
  writeFileSync(join(sdk, "index.js"), 'throw new Error("SDK initialization must never run");\n');
  pkg(join(consumer, "node_modules", "undici"), { name: "undici", version: rootVersion });
  if (nestedVersion) pkg(join(sdk, "node_modules", "undici"), { name: "undici", version: nestedVersion });
  return { installed, sdk };
}

test("installed SDK gate accepts deduplicated patched Undici in an override-free consumer", (t) => {
  const { installed } = fixture(t);
  const versions = assertInstalledUndici(installed);
  assert.equal(versions.undici, "8.12.3");
  assert.equal(versions.sdkUndici, "8.12.3");
});

test("installed SDK gate accepts two patched copies", (t) => {
  const { installed, sdk } = fixture(t, { nestedVersion: "8.12.3" });
  assert.equal(assertInstalledUndici(installed).sdkUndiciPath, join(sdk, "node_modules", "undici", "package.json"));
});

test("installed SDK gate resolves an SDK nested beneath the first-party package", (t) => {
  const { installed, sdk } = fixture(t, { nestedSdk: true, nestedVersion: "8.12.3" });
  assert.equal(assertInstalledUndici(installed).sdkUndiciPath, join(sdk, "node_modules", "undici", "package.json"));
});

test("installed SDK gate blocks a vulnerable nested copy despite a patched root", (t) => {
  const { installed } = fixture(t, { nestedVersion: "8.10.2" });
  assert.throws(() => assertInstalledUndici(installed), /release blocked: Pi SDK resolves unsafe\/unreviewed Undici/);
});

test("installed SDK gate blocks an unreviewed root or unsafe/ranged staged requirement", (t) => {
  const { installed } = fixture(t, { rootVersion: "8.10.2", nestedVersion: "8.12.3" });
  assert.throws(() => assertInstalledUndici(installed), /release blocked: installed root Undici/);
  for (const expected of ["8.10.2", "8.12.2", "^8.12.3", undefined]) {
    const f = fixture(t, { expected });
    // An explicit missing requirement must exercise the same fail-closed path.
    if (expected === undefined) writeFileSync(join(f.installed, "package.json"), '{"name":"@agegr/pi-web"}');
    assert.throws(() => assertInstalledUndici(f.installed), /release blocked: staged Undici/);
  }
});

test("installed tarball smoke checks SDK Undici before launching the server", () => {
  const source = readFileSync(new URL("../scripts/smoke-installed-package.mjs", import.meta.url), "utf8");
  const check = source.indexOf("const installedUndici = assertInstalledUndici(installedPackageRoot)");
  assert.ok(check > 0 && check < source.indexOf("const server = spawn("));
  assert.ok(source.includes('"--ignore-scripts", "--no-audit"'));
  assert.ok(!source.includes("import.meta.resolve(name,"), "runtime resolution must be anchored to the installed package");
  const pack = readFileSync(new URL("../scripts/pack-tanstack.mjs", import.meta.url), "utf8");
  assert.ok(pack.includes('["scripts/smoke-installed-package.mjs", tarballPath]'));
  assert.ok(!pack.includes('existsSync("scripts/smoke-installed-package.mjs")'), "release smoke must be mandatory");
});
