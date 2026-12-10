"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Starred / archived / pinned-recent session ids, shared through the server so
 * two browsers on the same machine agree. They used to be browser-local.
 */

export type SessionFlagKind = "starred" | "archived" | "pinnedRecent";

interface Flags {
  starred: Set<string>;
  archived: Set<string>;
  pinnedRecent: Set<string>;
}

interface FlagsPayload {
  starred?: unknown;
  archived?: unknown;
  pinnedRecent?: unknown;
}

const EMPTY: Flags = { starred: new Set(), archived: new Set(), pinnedRecent: new Set() };

/** Browser-local leftovers: pushed to the server once, then removed. */
const LEGACY_KEYS: Record<SessionFlagKind, string> = {
  starred: "pi-web:starred-session-ids",
  archived: "pi-web:archived-session-ids",
  pinnedRecent: "pi-web:pinned-recent-session-ids",
};

function toSet(value: unknown): Set<string> {
  return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
}

function readLegacy(): Partial<Record<SessionFlagKind, string[]>> | null {
  if (typeof window === "undefined") return null;
  const legacy: Partial<Record<SessionFlagKind, string[]>> = {};
  for (const kind of Object.keys(LEGACY_KEYS) as SessionFlagKind[]) {
    try {
      const raw = window.localStorage.getItem(LEGACY_KEYS[kind]);
      if (!raw) continue;
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) legacy[kind] = parsed.filter((id): id is string => typeof id === "string");
    } catch {
      // Ignore a corrupt legacy value; the key is removed below anyway.
    }
  }
  return Object.keys(legacy).length ? legacy : null;
}

export function useSessionFlags() {
  const [flags, setFlags] = useState<Flags>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const migratedRef = useRef(false);

  const apply = useCallback((payload: FlagsPayload | null) => {
    setFlags({
      starred: toSet(payload?.starred),
      archived: toSet(payload?.archived),
      pinnedRecent: toSet(payload?.pinnedRecent),
    });
  }, []);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/session-flags", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      apply(await response.json() as FlagsPayload);
      setError(null);
    } catch {
      setError("sessionFlags.loadFailed");
    }
  }, [apply]);

  // One-time migration of the ids a browser kept in localStorage.
  const migrateLegacy = useCallback(async () => {
    if (migratedRef.current) return;
    migratedRef.current = true;
    const legacy = readLegacy();
    if (!legacy) return;
    let migrated = true;
    for (const [kind, ids] of Object.entries(legacy) as [SessionFlagKind, string[]][]) {
      try {
        const response = await fetch("/api/session-flags", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind, ids, value: true }),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
      } catch {
        migrated = false;
      }
    }
    if (!migrated) return;
    try {
      for (const kind of Object.keys(LEGACY_KEYS) as SessionFlagKind[]) window.localStorage.removeItem(LEGACY_KEYS[kind]);
    } catch {
      // Browser storage is best-effort.
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await migrateLegacy();
      await refresh();
      setLoading(false);
    })();
  }, [migrateLegacy, refresh]);

  // Another tab or browser may have changed them; re-read when this one returns.
  useEffect(() => {
    const sync = () => { void refresh(); };
    const onVisibility = () => { if (document.visibilityState === "visible") sync(); };
    window.addEventListener("focus", sync);
    window.addEventListener("online", sync);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("online", sync);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  const mutate = useCallback(async (kind: SessionFlagKind, ids: string[], value: boolean) => {
    if (ids.length === 0) return;
    const previous = flags;
    setFlags({
      starred: new Set(previous.starred),
      archived: new Set(previous.archived),
      pinnedRecent: new Set(previous.pinnedRecent),
      [kind]: (() => {
        const next = new Set(previous[kind]);
        for (const id of ids) {
          if (value) next.add(id);
          else next.delete(id);
        }
        return next;
      })(),
    } as Flags);
    setError(null);
    try {
      const response = await fetch("/api/session-flags", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, ids, value }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      apply(await response.json() as FlagsPayload);
    } catch {
      setError("sessionFlags.saveFailed");
      await refresh();
    }
  }, [apply, flags, refresh]);

  const setStar = useCallback((id: string, value: boolean) => { void mutate("starred", [id], value); }, [mutate]);
  const setArchived = useCallback((ids: string | string[], value: boolean) => {
    void mutate("archived", Array.isArray(ids) ? ids : [ids], value);
  }, [mutate]);
  const setPinnedRecent = useCallback((id: string, value: boolean) => { void mutate("pinnedRecent", [id], value); }, [mutate]);

  return { ...flags, loading, error, refresh, setStar, setArchived, setPinnedRecent };
}
