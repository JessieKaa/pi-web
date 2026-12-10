import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });

/** The route caches its lookup on globalThis, so each case starts clean. */
async function freshRoute() {
  delete globalThis.__piWebAppUpdateCache;
  const { GET } = await jiti.import("./route.ts");
  return GET;
}

function stubFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => { globalThis.fetch = original; };
}

test("a reachable registry yields the current and latest versions", async () => {
  const GET = await freshRoute();
  const restore = stubFetch(async () => Response.json({ version: "0.16.0" }));
  try {
    const response = await GET();
    assert.equal(response.status, 200);
    const body = await response.json();
    // The build injects NEXT_PUBLIC_APP_VERSION; under the test runner it is absent.
    assert.equal(body.currentVersion, process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0");
    assert.equal(body.latestVersion, "0.16.0");
    assert.equal(body.updateAvailable, true);
  } finally {
    restore();
  }
});

test("an unreachable registry reports 502 instead of failing the request", async () => {
  const GET = await freshRoute();
  // This is what the install smoke must tolerate: a host that cannot reach
  // registry.npmjs.org is an environment fact, not a broken route.
  const restore = stubFetch(async () => { throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org"); });
  try {
    const response = await GET();
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /ENOTFOUND/);
  } finally {
    restore();
  }
});

test("a registry error status is reported as 502 too", async () => {
  const GET = await freshRoute();
  const restore = stubFetch(async () => new Response("nope", { status: 503 }));
  try {
    assert.equal((await GET()).status, 502);
  } finally {
    restore();
  }
});

test("a cached success survives a later registry failure", async () => {
  const GET = await freshRoute();
  let fail = false;
  const restore = stubFetch(async () => {
    if (fail) throw new Error("offline");
    return Response.json({ version: "0.17.0" });
  });
  try {
    assert.equal((await GET()).status, 200);
    fail = true;
    const cached = await GET();
    assert.equal(cached.status, 200, "the last good value keeps the banner quiet");
    assert.equal((await cached.json()).latestVersion, "0.17.0");
  } finally {
    restore();
  }
});
