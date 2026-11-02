# Dependency security updates

## Reviewed update batch

The security update preserves the selected Pi SDK version (currently 1.0.0) and
updates the HTTP, rendering, parsing, and TanStack runtime dependencies:

| Dependency | Reviewed version |
| --- | --- |
| `@tanstack/react-start` | 1.169.4 |
| `@tanstack/react-router` | 1.170.46 |
| `@tanstack/start-server-core` | 1.169.45 |
| `seroval` / `seroval-plugins` | 1.7.6 |
| `undici` | 8.12.3, including SDK resolution |
| `@xmldom/xmldom` | 0.8.15 |
| `dompurify` | 3.4.17 |
| `vite` | 8.3.5 |
| `js-yaml` | 5.5.0; nested 4.x copies use 4.3.2 |

Compatible transitive updates also cover brace expansion, URI decoding, source
maps, Zod, filesystem copying, and color parsing. `lib/dependency-security.test.mjs`
checks the relevant lockfile floors and installed versions. These checks cover
the reviewed advisories; future advisories still require a fresh audit.

The application uses ordinary API routes. Its unused `/_serverFn` transport is
blocked at the server entry before request-body parsing. Intentional adoption of
server functions requires revisiting that block and their authentication policy.

## Pi SDK shrinkwrap exception

The published Pi SDK carries an `npm-shrinkwrap.json` that pins Undici 8.10.2.
With npm 10.9.4, a root-lock SDK entry marked `hasShrinkwrap: true` causes npm to
reload that subtree and bypass the effective root override. `npm ls` can label
the old copy "overridden" while its installed version remains vulnerable.

The repository therefore uses both:

- A direct, pinned Undici dependency and `"overrides": { "undici": "$undici" }`.
- A reviewed root lockfile with the SDK entry's `hasShrinkwrap` marker omitted
  and every retained Undici entry resolved to the patched package and integrity.

The SDK tarball and its integrity remain unchanged. All other SDK dependencies
remain governed by the reviewed root lock. This exception is verified with fresh
`npm ci`, repeated installation, and runtime resolution from the SDK directory.
It depends on npm behavior tested with **npm 10.9.4 / Node 22.22.1**.

### Regenerating the lockfile

Deleting the lockfile and resolving registry metadata again can restore the
marker and old subtree. Review the entire regenerated diff, retain the chosen Pi
versions, and restore the exception before accepting the lock. With the direct
Undici pin and override already set, the following repair updates the affected
metadata together:

```js
const fs = require("node:fs");
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
const sdk = "node_modules/@earendil-works/pi-coding-agent";
const undici = lock.packages["node_modules/undici"];
if (!lock.packages[sdk] || !undici || undici.version !== "8.12.3") {
  throw new Error("Review the selected SDK and patched Undici version first");
}
delete lock.packages[sdk].hasShrinkwrap;
const nested = `${sdk}/node_modules/undici`;
if (lock.packages[nested]) lock.packages[nested] = structuredClone(undici);
fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
```

Run a fresh `npm ci` and the dependency/HTTP regression tests afterward. Confirm
`npm ls undici --all` and actual SDK resolution agree; a deduplicated SDK copy is
valid. Keep the metadata/version guards enabled when changing npm versions.

## npm publication boundary

Source-checkout pins do not propagate automatically to consumers of the staged
npm package. Actual npm 10.9.4 direct-tarball installs can restore the SDK's old
Undici even when the first-party tarball contains a reviewed shrinkwrap. The
installed-package smoke test therefore verifies both application and SDK
resolution before startup and fails the release on a mismatch. Publication
remains blocked until that installation contract is remediated; see
[`npm-undici-publication.md`](./npm-undici-publication.md) for the experiments and
current boundary. No production artifact was built as part of this update.

## Verification and remaining work

```bash
npm ci
node --experimental-strip-types --test \
  lib/dependency-security.test.mjs lib/http-dispatcher.test.mjs \
  lib/tanstack-server-functions.test.mjs app/api/files/docx-preview.test.mjs
node_modules/.bin/tsc --noEmit
npm run lint
npm audit
npm audit --omit=dev
```

Run the complete test suite with an isolated `PI_CODING_AGENT_DIR` and with the
inherited `PI_WEB_IDLE_TIMEOUT_MS` unset. Production builds remain a separate
release gate; follow the repository's external-output and build restrictions.

At verification, the full audit dropped from 36 to 18 affected packages: zero
critical/high, 12 moderate, and 6 low. The production-only view contains two
moderate entries (minimatch and its affected SDK parent). The first update batch
leaves minimatch-related moderate findings and KaTeX-related low findings for
separately reviewed upgrades. Dependencies listed
as dev-only can still contribute code to browser or document-preview bundles.
Use a fresh audit plus reachability review when prioritizing subsequent work.
