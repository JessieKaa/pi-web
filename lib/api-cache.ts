/**
 * Client-side JSON fetcher that revalidates instead of re-downloading.
 *
 * Several parts of the shell read the same list endpoints (`/api/sessions` is
 * megabytes of JSON on a large profile) and each used to pay the full transfer.
 * The server tags those responses with an ETag, so a repeat read sends
 * `If-None-Match` and receives `304` with no body. Concurrent reads of one URL
 * share a single request.
 *
 * `force` drops the stored payload so the next read revalidates unconditionally;
 * a request already in flight is joined instead of duplicated, because the
 * server coalesces its own scans the same way.
 */

type CacheEntry = {
  etag: string | null;
  data: unknown;
};

const entries = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<unknown>>();
/** List payloads are megabytes each, so only a handful of URLs are retained. */
const MAX_CACHED_URLS = 4;

function remember(url: string, entry: CacheEntry): void {
  entries.delete(url);
  entries.set(url, entry);
  while (entries.size > MAX_CACHED_URLS) {
    const oldest = entries.keys().next();
    if (oldest.done) break;
    entries.delete(oldest.value);
  }
}

export function clearCachedJson(): void {
  entries.clear();
  inFlight.clear();
}

async function loadJson(
  url: string,
  cached: CacheEntry | undefined,
): Promise<CacheEntry> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (cached?.etag) headers["If-None-Match"] = cached.etag;
  const response = await fetch(url, { cache: "no-store", headers });
  if (response.status === 304 && cached) return cached;
  if (response.status === 304) {
    // A 304 with nothing stored means the tag outlived its payload (an eviction
    // or a forced refetch raced us). Read it again unconditionally, once.
    const retry = await fetch(url, { cache: "no-store", headers: { Accept: "application/json" } });
    if (!retry.ok) throw new Error(`HTTP ${retry.status}`);
    return { data: await retry.json(), etag: retry.headers.get("ETag") };
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return { data: await response.json(), etag: response.headers.get("ETag") };
}

export function fetchJsonCached<T>(
  url: string,
  options: { force?: boolean; cacheKey?: string } = {},
): Promise<T> {
  // A refresh URL (`?force=1`) is the same resource as its canonical form, so
  // both keep one cached payload instead of two megabytes of separate copies.
  const key = options.cacheKey ?? url;
  if (options.force) entries.delete(key);

  const pending = inFlight.get(key);
  if (pending) return pending as Promise<T>;

  const request = loadJson(url, entries.get(key)).then((entry) => {
    remember(key, entry);
    return entry.data as T;
  });

  inFlight.set(key, request);
  return request.finally(() => {
    if (inFlight.get(key) === request) inFlight.delete(key);
  });
}

/** Non-throwing variant for call sites that render a fallback instead of an error. */
export async function tryFetchJsonCached<T>(
  url: string,
  options: { force?: boolean } = {},
): Promise<T | null> {
  try {
    return await fetchJsonCached<T>(url, options);
  } catch {
    return null;
  }
}
