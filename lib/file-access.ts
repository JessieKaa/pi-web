import { existsSync, readdirSync } from "fs";
import { homedir } from "os";
import path from "path";
import { getAdditionalAllowedRoots } from "./allowed-roots";
import { isExistingPathWithinRoots, isPathWithinRoots } from "./path-security";
import { readProjectPreferences } from "./project-registry";
import { listAllSessions } from "./session-reader";
import { isWindowsAbsolutePath, toSlashPath } from "./paths";
export { allowFileRoot } from "./allowed-roots";
export { isWindowsAbsolutePath, toSlashPath } from "./paths";

// Cache for the allowed-roots set. Without this, every file list/read request
// re-scans every pi session on disk just to check access. The cache lives on
// globalThis so it survives Next.js hot-reload. Explicit roots added through
// allowFileRoot() are appended to the cached set immediately, so a long TTL
// does not delay newly-created cwds in pi-web.
declare global {
  var __piAllowedRootsCache: { roots: Set<string>; expiresAt: number } | undefined;
}

const ALLOWED_ROOTS_TTL_MS = 5 * 60_000;
// Even when the roots cache expires, reuse a recent session scan instead of
// walking every .jsonl file again.
const ALLOWED_ROOTS_SESSION_SCAN_MAX_AGE_MS = 30_000;

export async function getAllowedFileRoots(): Promise<Set<string>> {
  const now = Date.now();
  const cached = globalThis.__piAllowedRootsCache;
  if (cached && cached.expiresAt > now) return cached.roots;

  const sessions = await listAllSessions({ maxAgeMs: ALLOWED_ROOTS_SESSION_SCAN_MAX_AGE_MS });
  const roots = new Set<string>();
  // A migrated catalogue can contain hundreds of paths that do not exist on
  // this machine. Checking each one with existsSync() is slow on macOS (every
  // /home lookup goes through the automounter), and carrying them into the
  // roots set makes every later isExistingPathWithinRoots() call resolve them.
  // Check a shared two-segment prefix once, then only stat roots beneath it.
  const prefixCache = new Map<string, boolean>();
  const addExistingRoot = (value: string) => {
    const root = toSlashPath(value);
    if (isWindowsAbsolutePath(root)) {
      if (existsSync(root)) roots.add(root);
      return;
    }
    const parts = root.split("/");
    const prefix = parts.length > 2 ? `/${parts[1]}/${parts[2]}` : `/${parts[1] ?? ""}`;
    let prefixExists = prefixCache.get(prefix);
    if (prefixExists === undefined) {
      prefixExists = existsSync(prefix);
      prefixCache.set(prefix, prefixExists);
    }
    if (prefixExists && existsSync(root)) roots.add(root);
  };
  for (const s of sessions) {
    if (s.cwd) addExistingRoot(s.cwd);
    // The project root (main repo shared by all worktrees) is browsable too —
    // the project dropdown lists it even when only worktrees have sessions.
    if (s.projectRoot) addExistingRoot(s.projectRoot);
  }

  // Also allow ~/pi-cwd-* directories created by the default-cwd endpoint.
  try {
    for (const name of readdirSync(homedir())) {
      if (/^pi-cwd-\d{8}$/.test(name)) {
        addExistingRoot(path.join(homedir(), name));
      }
    }
  } catch {
    // ignore if home is unreadable
  }

  // Registered projects stay browsable across restarts even when they have no
  // sessions yet (or their sessions live outside this machine).
  for (const project of readProjectPreferences()) {
    if (!project.removed) addExistingRoot(project.path);
  }

  for (const root of getAdditionalAllowedRoots()) roots.add(root);

  // Measure the TTL from the end of the scan: a cold scan can take several
  // seconds, and an expiry computed before it would already be stale when the
  // cache is written. That made every /api/models request rescan all sessions.
  globalThis.__piAllowedRootsCache = { roots, expiresAt: Date.now() + ALLOWED_ROOTS_TTL_MS };
  return roots;
}

/** Authorize a path lexically, without touching the filesystem. */
export function isFilePathAllowed(target: string, allowedRoots: Set<string>): boolean {
  return isPathWithinRoots(target, allowedRoots);
}

/** Authorize an existing path after resolving symbolic links. */
export function isExistingFilePathAllowed(target: string, allowedRoots: Set<string>): boolean {
  return isExistingPathWithinRoots(target, allowedRoots);
}
