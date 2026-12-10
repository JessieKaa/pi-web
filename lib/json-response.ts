import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

const MIN_GZIP_BYTES = 1024;

function acceptedEncodingQuality(header: string, encoding: string): number {
  let wildcardQuality: number | undefined;
  for (const item of header.split(",")) {
    const [rawName, ...rawParameters] = item.trim().split(";");
    const name = rawName.trim().toLowerCase();
    let quality = 1;
    for (const rawParameter of rawParameters) {
      const match = /^\s*q\s*=\s*(.*?)\s*$/i.exec(rawParameter);
      if (!match) continue;
      const value = match[1];
      quality = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value) ? Number(value) : 0;
    }
    if (name === encoding) return quality;
    if (name === "*") wildcardQuality = quality;
  }
  return wildcardQuality ?? 0;
}

function appendVary(headers: Headers, value: string): void {
  const current = headers.get("Vary");
  if (!current) {
    headers.set("Vary", value);
    return;
  }
  if (!current.split(",").some((entry) => entry.trim().toLowerCase() === value.toLowerCase())) {
    headers.set("Vary", `${current}, ${value}`);
  }
}

/**
 * Cache tag for one serialized payload. Callers keep `Cache-Control: no-store`
 * so browsers never serve a stale copy on their own; the client compares tags
 * explicitly and skips a multi-hundred-kilobyte body when nothing changed.
 */
function etagFor(body: string): string {
  return `"${createHash("sha1").update(body).digest("base64url")}"`;
}

function etagMatches(header: string, etag: string): boolean {
  return header.split(",").some((candidate) => {
    const value = candidate.trim();
    if (value === "*") return true;
    // Strong comparison, tolerating the weak prefix some clients echo back.
    return (value.startsWith("W/") ? value.slice(2) : value) === etag;
  });
}

export function jsonResponse(
  request: Request,
  data: unknown,
  init: ResponseInit = {},
): Response {
  const body = JSON.stringify(data);
  const isLargeEnough = Buffer.byteLength(body) >= MIN_GZIP_BYTES;
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");

  if (isLargeEnough) {
    appendVary(headers, "Accept-Encoding");
  }

  const etag = etagFor(body);
  headers.set("ETag", etag);
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch && etagMatches(ifNoneMatch, etag)) {
    // 304 carries no body, so it also skips the gzip work below.
    headers.delete("Content-Type");
    return new Response(null, { ...init, status: 304, headers });
  }

  if (
    isLargeEnough
    && acceptedEncodingQuality(request.headers.get("Accept-Encoding") ?? "", "gzip") > 0
  ) {
    headers.set("Content-Encoding", "gzip");
    const compressed = new Blob([body]).stream().pipeThrough(new CompressionStream("gzip"));
    return new Response(compressed, { ...init, headers });
  }

  return new Response(body, { ...init, headers });
}

interface CachedPayload {
  body: string;
  etag: string;
  gzip: ArrayBuffer | null;
}

/**
 * A large, expensive body (`/api/sessions` is ~2 MB) is serialized, hashed, and
 * gzipped once per revision instead of on every poll. Callers provide a key that
 * changes whenever the data does; `null` bypasses the cache for a forced read.
 */
const payloadCache = new Map<string, CachedPayload>();
const MAX_CACHED_PAYLOADS = 4;

function rememberPayload(key: string, payload: CachedPayload): void {
  payloadCache.delete(key);
  payloadCache.set(key, payload);
  while (payloadCache.size > MAX_CACHED_PAYLOADS) {
    const oldest = payloadCache.keys().next().value;
    if (oldest === undefined) break;
    payloadCache.delete(oldest);
  }
}

export function jsonResponseCached(
  request: Request,
  data: unknown,
  options: { cacheKey: string | null; init?: ResponseInit } = { cacheKey: null },
): Response {
  const init = options.init ?? {};
  const key = options.cacheKey;
  let payload = key === null ? undefined : payloadCache.get(key);
  if (!payload) {
    const body = JSON.stringify(data);
    payload = { body, etag: etagFor(body), gzip: null };
    if (key !== null) rememberPayload(key, payload);
  }

  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  const isLargeEnough = payload.body.length >= MIN_GZIP_BYTES;
  if (isLargeEnough) appendVary(headers, "Accept-Encoding");
  headers.set("ETag", payload.etag);

  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch && etagMatches(ifNoneMatch, payload.etag)) {
    headers.delete("Content-Type");
    return new Response(null, { ...init, status: 304, headers });
  }

  if (isLargeEnough && acceptedEncodingQuality(request.headers.get("Accept-Encoding") ?? "", "gzip") > 0) {
    if (!payload.gzip) {
      const compressed = gzipSync(payload.body);
      payload.gzip = compressed.buffer.slice(compressed.byteOffset, compressed.byteOffset + compressed.byteLength) as ArrayBuffer;
    }
    headers.set("Content-Encoding", "gzip");
    return new Response(payload.gzip, { ...init, headers });
  }
  return new Response(payload.body, { ...init, headers });
}
