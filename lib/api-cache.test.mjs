import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { fetchJsonCached, tryFetchJsonCached, clearCachedJson } = await jiti.import("./api-cache.ts");

/** Records every request and answers as a revalidating server would. */
function stubFetch(routes) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers ?? {});
    calls.push({ url: String(url), ifNoneMatch: headers.get("If-None-Match"), cache: init.cache });
    const route = routes[String(url)];
    if (!route) return new Response("missing", { status: 404 });
    const etag = `"${route.etag}"`;
    if (headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
    return new Response(JSON.stringify(route.body), { status: 200, headers: { ETag: etag, "Content-Type": "application/json" } });
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test("revalidates with the stored ETag and reuses the body on 304", async (t) => {
  clearCachedJson();
  const { calls, restore } = stubFetch({ "/api/x": { etag: "v1", body: { value: 1 } } });
  t.after(restore);

  assert.deepEqual(await fetchJsonCached("/api/x"), { value: 1 });
  assert.deepEqual(await fetchJsonCached("/api/x"), { value: 1 });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].ifNoneMatch, null);
  assert.equal(calls[1].ifNoneMatch, '"v1"');
  // The conditional request must still reach the server: no browser caching.
  assert.equal(calls[1].cache, "no-store");
});

test("a changed ETag replaces the cached payload", async (t) => {
  clearCachedJson();
  const route = { etag: "v1", body: { value: 1 } };
  const { calls, restore } = stubFetch({ "/api/y": route });
  t.after(restore);

  assert.deepEqual(await fetchJsonCached("/api/y"), { value: 1 });
  route.etag = "v2";
  route.body = { value: 2 };
  assert.deepEqual(await fetchJsonCached("/api/y"), { value: 2 });
  assert.equal(calls.length, 2);
});

test("concurrent reads of one URL share a single request", async (t) => {
  clearCachedJson();
  const { calls, restore } = stubFetch({ "/api/z": { etag: "v1", body: { value: 1 } } });
  t.after(restore);

  const [first, second, third] = await Promise.all([
    fetchJsonCached("/api/z"),
    fetchJsonCached("/api/z"),
    fetchJsonCached("/api/z"),
  ]);
  assert.equal(calls.length, 1);
  assert.deepEqual(first, second);
  assert.deepEqual(second, third);
});

test("force skips the stored ETag", async (t) => {
  clearCachedJson();
  const { calls, restore } = stubFetch({ "/api/w": { etag: "v1", body: { value: 1 } } });
  t.after(restore);

  await fetchJsonCached("/api/w");
  await fetchJsonCached("/api/w", { force: true });
  assert.equal(calls[1].ifNoneMatch, null);
});

test("failures throw, and the tolerant variant returns null", async (t) => {
  clearCachedJson();
  const { restore } = stubFetch({});
  t.after(restore);

  await assert.rejects(() => fetchJsonCached("/api/missing"), /HTTP 404/);
  assert.equal(await tryFetchJsonCached("/api/missing"), null);
});

test("a 304 without a stored payload refetches instead of returning undefined", async (t) => {
  clearCachedJson();
  stubFetch({ "/api/v": { etag: "v1", body: { value: 1 } } });
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers ?? {});
    calls.push(headers.get("If-None-Match"));
    // First call: pretend the client has a tag but evicted the payload.
    if (calls.length === 1) return new Response(null, { status: 304 });
    return new Response(JSON.stringify({ value: 9 }), { status: 200, headers: { ETag: '"v1"' } });
  };
  t.after(() => { globalThis.fetch = original; clearCachedJson(); });

  assert.deepEqual(await fetchJsonCached("/api/v"), { value: 9 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1], null);
});

test("a refresh URL shares the cached payload of its canonical form", async (t) => {
  clearCachedJson();
  const { calls, restore } = stubFetch({
    "/api/list": { etag: "v1", body: { value: 1 } },
    "/api/list?force=1": { etag: "v1", body: { value: 1 } },
  });
  t.after(restore);

  assert.deepEqual(await fetchJsonCached("/api/list"), { value: 1 });
  assert.deepEqual(await fetchJsonCached("/api/list?force=1", { cacheKey: "/api/list" }), { value: 1 });

  assert.equal(calls.length, 2);
  // The refresh revalidates the shared tag instead of re-downloading the body.
  assert.equal(calls[1].url, "/api/list?force=1");
  assert.equal(calls[1].ifNoneMatch, '"v1"');
});
