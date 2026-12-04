import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Context-file policy for Pi Web sessions.
 *
 * The SDK hardcodes its discovery list in `loadContextFileFromDir()`:
 * `AGENTS.override.md` wins over `AGENTS.md` in the same directory, and there is
 * no setting, env var, or extension hook to change that. Pi Web wants `AGENTS.md`
 * to always win, so it filters the already-resolved list through the
 * `agentsFilesOverride` hook that `DefaultResourceLoader` exposes
 * (`createAgentSessionServices({ resourceLoaderOptions })`).
 *
 * Discovery order is preserved: only the winning file of a directory is replaced,
 * so global -> ancestor -> cwd ordering is untouched.
 */

export type ContextFile = { path: string; content: string };

/** Filenames Pi Web never loads as context. */
export const IGNORED_CONTEXT_FILENAMES: ReadonlySet<string> = new Set(["AGENTS.override.md"]);

/**
 * Same-directory fallbacks, in the SDK's own precedence order (minus the ignored
 * entry). Mirrors `loadContextFileFromDir()` so we never pick a file the SDK
 * would have skipped below a higher-precedence name.
 */
export const PREFERRED_CONTEXT_FILENAMES: readonly string[] = [
  "AGENTS.md",
  "AGENTS.MD",
  "CLAUDE.md",
  "CLAUDE.MD",
];

export interface ContextFileSystem {
  isFile(path: string): boolean;
  readFile(path: string): string;
}

/** Drops a UTF-8 BOM the same way the SDK's `stripBom()` does. */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

const defaultContextFileSystem: ContextFileSystem = {
  isFile(path) {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  readFile(path) {
    return stripBom(readFileSync(path, "utf-8"));
  },
};

/** First preferred context file that exists as a regular file in `dir`. */
export function findPreferredContextFile(
  dir: string,
  fs: ContextFileSystem = defaultContextFileSystem,
): string | undefined {
  for (const filename of PREFERRED_CONTEXT_FILENAMES) {
    const candidate = join(dir, filename);
    if (existsSync(candidate) && fs.isFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Replace every `AGENTS.override.md` the SDK resolved with its same-directory
 * `AGENTS.md` (falling back through `CLAUDE.md`). A directory that only has an
 * `AGENTS.override.md` contributes no context at all, which is the point of the
 * policy: those files are never read.
 *
 * Shape matches `DefaultResourceLoaderOptions.agentsFilesOverride`.
 */
export function preferAgentsMdContextFiles(
  base: { agentsFiles: ContextFile[] },
  fs: ContextFileSystem = defaultContextFileSystem,
): { agentsFiles: ContextFile[] } {
  const agentsFiles: ContextFile[] = [];
  const seen = new Set<string>();

  for (const file of base.agentsFiles) {
    let resolved = file;
    if (IGNORED_CONTEXT_FILENAMES.has(basename(file.path))) {
      const replacement = findPreferredContextFile(dirname(file.path), fs);
      // No AGENTS.md next to the override: skip this directory entirely.
      if (!replacement) continue;
      resolved = { path: replacement, content: fs.readFile(replacement) };
    }
    if (seen.has(resolved.path)) continue;
    seen.add(resolved.path);
    agentsFiles.push(resolved);
  }

  return { agentsFiles };
}
