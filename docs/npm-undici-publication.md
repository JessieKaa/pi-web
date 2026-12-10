# Pi 1.0 Undici publication blocker (npm 10.9.4)

> **Status with Pi 1.9.0 (current pin).** The SDK no longer publishes an
> `npm-shrinkwrap.json` and declares `undici` `8.12.4` exactly, so the shrinkwrap
> re-inflation recorded below no longer applies. The release gate in
> `scripts/assert-installed-undici.mjs` must still be re-run against the 1.9.0 pins
> before publishing; everything below describes the 1.0.0 experiments.

**Release remains blocked until the installed-package gate passes.** Source-install safety and published-install safety have separate verification surfaces.

Pi SDK 1.0.0 ships an npm shrinkwrap pinning Undici 8.10.2. The reviewed source lock removes the SDK entry's `hasShrinkwrap` flag and resolves Undici 8.12.3 under a root override. Staging currently copies production dependency declarations and drops both that lock and the root override. A consumer therefore resolves the original SDK shrinkwrap again.

## Actual packed-package experiment

Tested Node 22.22.1, npm 10.9.4, with actual published `@earendil-works/pi-coding-agent@1.0.0` and `undici@8.12.3`. All experiments used temporary directories, `npm pack --json --ignore-scripts --no-audit --no-fund`, and consumer `npm install --ignore-scripts --no-audit --no-fund --prefer-offline`. Both publisher and consumer manifests omitted overrides. No application build or SDK initialization ran.

Two fixtures were packed:

1. Minimal SDK + Undici, with the reviewed source-lock workaround (SDK `hasShrinkwrap` omitted, both Undici entries 8.12.3).
2. A snapshot of the integration worktree's current manifest and production root-lock entries, including Pi 1.0.0, TanStack React Router 1.170.46, React Start 1.169.4, and Undici 8.12.3. Dev-only entries and root devDependencies were excluded. The source lock's existing SDK and Undici placements were preserved.

Each first-party tarball contained exactly `package.json` and `npm-shrinkwrap.json`; `files` explicitly included `npm-shrinkwrap.json`. Consumer manifests contained no overrides. The same tarball was installed in two fresh consumers:

| Installation | First-party Undici | Undici resolved **from SDK** | Outcome |
| --- | --- | --- | --- |
| `npm install /absolute/path/fixture.tgz` | 8.12.3 | **8.10.2** | Release gate fails |
| Registry-style install of fixture@1.0.0 | 8.12.3 | **8.12.3** | Dependency gate passes |

Registry-style consumption used an isolated loopback HTTP registry serving the exact packed bytes and a normal version manifest carrying `_hasShrinkwrap: true` and the tarball SHA-512 integrity. This exercised npm's registry metadata path without publishing or using credentials. Existing dependency tarballs were fetched from their resolved URLs/cache.

The distinction follows npm's implementation: Pacote's direct tarball manifest reader reads package.json without deriving `_hasShrinkwrap` from the archive. Registry metadata supplies that flag. Arborist only inflates the first-party shrinkwrap when its node has `hasShrinkwrap`; without it, npm resolves ordinary dependency declarations and re-inflates the SDK's original shrinkwrap.

Evidence from this investigation is retained under `/tmp/pi-undici-overrides.00BejO/`: `publication-proof.py`, `publication-proof-results.txt`, `publication-full-proof-results.txt`, and the two `publication-*-proof/` trees (packed manifests, shrinkwraps, tarballs, install logs and consumers). Temporary evidence is machine-local and may be cleaned later.

## Fail-closed release behavior

`scripts/assert-installed-undici.mjs` resolves the SDK package from the installed first-party package and then resolves `undici/package.json` **from that SDK**. It requires both first-party and SDK resolutions to match the exact reviewed patched 8.x manifest version (at least 8.12.3). It handles both nested and hoisted SDK installations, including import-only SDK exports, without loading SDK code.

`scripts/smoke-installed-package.mjs` executes that assertion immediately after installing the exact tarball and before starting the server. `scripts/pack-tanstack.mjs` makes this smoke mandatory. The existing staging format and manifest file list are unchanged: adding a shrinkwrap alone would leave direct-tarball consumption unsafe.

Focused offline tests:

```bash
node --test lib/installed-undici.test.mjs lib/tanstack-package.test.mjs
```

## Decisions required before remediation

- A first-party production shrinkwrap is a viable **registry-only** direction. It requires a registry-style release smoke and an explicit supported-installation decision for direct tarballs. Its generation must preserve the reviewed production graph and include the shrinkwrap in `files`.
- Supporting both registry and direct-tarball installs needs a further verified package-manager/upstream packaging fix or another explicitly approved packaging contract. Root consumer overrides can protect a controlled source installation; downstream users cannot be assumed to supply them.
- SDK vendoring, dependency mutation during install, and publishing an artifact after bypassing the installed gate remain outside this remediation.

The current change implements the release gate and records the blocker. It does not claim that npm publication is remediated.
