import { existsSync, realpathSync } from "fs";
import path from "path";
import { isWindowsAbsolutePath } from "./paths";

/**
 * Lexical containment check. Accepts either canonical form on both sides: it
 * re-resolves through path.win32/path.posix and case-folds on Windows, so
 * separator style and drive-letter case never decide the answer.
 */
export function isPathWithinRoots(target: string, roots: Set<string>): boolean {
  for (const root of roots) {
    const useWindowsRules = isWindowsAbsolutePath(target) || isWindowsAbsolutePath(root);
    const resolver = useWindowsRules ? path.win32 : path;
    const sep = useWindowsRules ? "\\" : path.sep;
    const normalized = resolver.resolve(target);
    const normalizedRoot = resolver.resolve(root);
    const comparable = useWindowsRules ? normalized.toLowerCase() : normalized;
    const comparableRoot = useWindowsRules ? normalizedRoot.toLowerCase() : normalizedRoot;
    const rootWithSep = comparableRoot.endsWith(sep) ? comparableRoot : comparableRoot + sep;
    if (comparable === comparableRoot || comparable.startsWith(rootWithSep)) return true;
  }
  return false;
}

export function isExistingPathWithinRoots(target: string, roots: Set<string>): boolean {
  let realTarget: string;
  try {
    realTarget = realpathSync(target);
  } catch {
    return false;
  }

  // Fast path: most targets and roots are already canonical. Avoid resolving
  // every root: a migrated session catalogue can contribute hundreds of roots
  // that do not exist on this machine, and realpathSync() on each of them on
  // every API request costs seconds.
  if (isPathWithinRoots(realTarget, roots)) return true;

  // Symlinked roots (e.g. /tmp -> /private/tmp) need their own resolution.
  // A root that does not exist cannot contain an existing target, so skip it.
  for (const root of roots) {
    if (!existsSync(root)) continue;
    try {
      if (isPathWithinRoots(realTarget, new Set([realpathSync(root)]))) return true;
    } catch {
      // Ignore stale or unreadable roots.
    }
  }
  return false;
}
