import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { jsonResponse, jsonResponseCached } = await jiti.import("./json-response.ts");

test("does not gzip a large JSON response when the client disables gzip", async () => {
  const response = jsonResponse(
    new Request("http://localhost/test", { headers: { "Accept-Encoding": "gzip;q=0, br" } }),
    { value: "large payload ".repeat(200) },
  );

  assert.equal(response.headers.get("Content-Encoding"), null);
  assert.match(response.headers.get("Vary") ?? "", /(?:^|,\s*)Accept-Encoding(?:\s*,|$)/i);
  assert.equal((await response.json()).value, "large payload ".repeat(200));
});

test("does not gzip when the gzip quality value is invalid", async () => {
  const response = jsonResponse(
    new Request("http://localhost/test", { headers: { "Accept-Encoding": "gzip;q=invalid, *;q=1" } }),
    { value: "large payload ".repeat(200) },
  );

  assert.equal(response.headers.get("Content-Encoding"), null);
  assert.equal((await response.json()).value, "large payload ".repeat(200));
});

test("leaves small JSON responses uncompressed", async () => {
  const response = jsonResponse(
    new Request("http://localhost/test", { headers: { "Accept-Encoding": "gzip" } }),
    { ok: true },
  );

  assert.equal(response.headers.get("Content-Encoding"), null);
  assert.deepEqual(await response.json(), { ok: true });
});

test("tags the payload with an ETag", async () => {
  const response = jsonResponse(new Request("http://localhost/test"), { ok: true });
  assert.match(response.headers.get("ETag") ?? "", /^"[A-Za-z0-9_-]+"$/);
  assert.deepEqual(await response.json(), { ok: true });
});

test("answers a matching If-None-Match with an empty 304", async () => {
  const first = jsonResponse(
    new Request("http://localhost/test", { headers: { "Accept-Encoding": "gzip" } }),
    { sessions: Array.from({ length: 200 }, (_, index) => ({ id: index })) },
  );
  const etag = first.headers.get("ETag");
  assert.ok(etag);

  const second = jsonResponse(
    new Request("http://localhost/test", {
      headers: { "Accept-Encoding": "gzip", "If-None-Match": etag },
    }),
    { sessions: Array.from({ length: 200 }, (_, index) => ({ id: index })) },
    { headers: { "Cache-Control": "no-store" } },
  );

  assert.equal(second.status, 304);
  assert.equal(second.headers.get("ETag"), etag);
  assert.equal(second.headers.get("Content-Encoding"), null);
  assert.equal(second.headers.get("Content-Type"), null);
  // The caller's cache policy survives the early return.
  assert.equal(second.headers.get("Cache-Control"), "no-store");
  assert.equal(await second.text(), "");
});

test("revalidates weak and wildcard If-None-Match forms but not a stale tag", async () => {
  const body = { value: "same payload ".repeat(80) };
  const etag = jsonResponse(new Request("http://localhost/test"), body).headers.get("ETag");

  const weak = jsonResponse(
    new Request("http://localhost/test", { headers: { "If-None-Match": `W/${etag}` } }),
    body,
  );
  assert.equal(weak.status, 304);

  const wildcard = jsonResponse(
    new Request("http://localhost/test", { headers: { "If-None-Match": "*" } }),
    body,
  );
  assert.equal(wildcard.status, 304);

  const stale = jsonResponse(
    new Request("http://localhost/test", { headers: { "If-None-Match": '"stale-tag"' } }),
    body,
  );
  assert.equal(stale.status, 200);
  assert.deepEqual(await stale.json(), body);
});

test("different payloads get different ETags", () => {
  const first = jsonResponse(new Request("http://localhost/test"), { value: 1 }).headers.get("ETag");
  const second = jsonResponse(new Request("http://localhost/test"), { value: 2 }).headers.get("ETag");
  assert.notEqual(first, second);
});

test("the cached variant serializes once per key", async () => {
  const big = { sessions: Array.from({ length: 200 }, (_, index) => ({ id: `s${index}`, firstMessage: "x".repeat(120) })) };
  // A getter counts serializations: the second call must reuse the payload.
  let reads = 0;
  const counted = { get sessions() { reads += 1; return big.sessions; } };
  const request = () => new Request("http://localhost/test", { headers: { "Accept-Encoding": "gzip" } });

  const first = jsonResponseCached(request(), counted, { cacheKey: "gen-1" });
  assert.equal(reads, 1);
  const body = await first.text();
  assert.equal(first.headers.get("Content-Encoding"), "gzip");

  const second = jsonResponseCached(request(), counted, { cacheKey: "gen-1" });
  assert.equal(reads, 1, "a cache hit does not serialize again");
  assert.equal(second.headers.get("ETag"), first.headers.get("ETag"));
  assert.equal(await second.text(), body);
});

test("a new key, a forced read, and revalidation behave like the plain variant", async () => {
  const data = { sessions: [{ id: "a" }] };
  const first = jsonResponseCached(new Request("http://localhost/test"), data, { cacheKey: "k1" });
  const etag = first.headers.get("ETag");
  assert.ok(etag);

  const revalidated = jsonResponseCached(
    new Request("http://localhost/test", { headers: { "If-None-Match": etag } }),
    data,
    { cacheKey: "k1" },
  );
  assert.equal(revalidated.status, 304);

  const changed = jsonResponseCached(new Request("http://localhost/test"), data, { cacheKey: "k2" });
  assert.equal(await changed.json() instanceof Object, true);

  const forced = jsonResponseCached(new Request("http://localhost/test"), data, { cacheKey: null });
  assert.equal(await (await forced.json()).sessions.length, 1);
});
