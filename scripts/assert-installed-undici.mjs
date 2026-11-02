import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Resolve through the consumer's installed package, including nested/shadowing
// copies. Source-checkout overrides and npm ls's "overridden" label are insufficient.
export function assertInstalledUndici(installedPackageRoot) {
  const manifestPath = join(installedPackageRoot, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const expected = manifest.dependencies?.undici;
  const version = /^8\.(\d+)\.(\d+)$/.exec(expected ?? "");
  assert.ok(
    version && (Number(version[1]) > 12 || (Number(version[1]) === 12 && Number(version[2]) >= 3)),
    "release blocked: staged Undici must be an exact patched 8.x version (>=8.12.3)",
  );

  const installedRequire = createRequire(manifestPath);
  const sdkManifestPath = findPackageJSON(
    "@earendil-works/pi-coding-agent",
    pathToFileURL(manifestPath).href,
  );
  assert.ok(sdkManifestPath, "release blocked: installed Pi SDK is missing");
  // Pi's import-only exports hide package.json from ordinary require.resolve.
  // findPackageJSON locates it without executing any SDK initialization.
  const sdkRequire = createRequire(sdkManifestPath);
  const versions = {
    undici: installedRequire("undici/package.json").version,
    sdkUndici: sdkRequire("undici/package.json").version,
    sdkUndiciPath: sdkRequire.resolve("undici/package.json"),
  };
  assert.equal(versions.undici, expected, "release blocked: installed root Undici differs from the staged version");
  assert.equal(
    versions.sdkUndici,
    expected,
    `release blocked: Pi SDK resolves unsafe/unreviewed Undici at ${versions.sdkUndiciPath}`,
  );
  return versions;
}
