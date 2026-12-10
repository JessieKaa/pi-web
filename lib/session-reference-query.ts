import { isBackslashEscaped, sessionReferenceProtection } from "./session-reference-protection";

/**
 * The `#` token that should open the session picker at `caret`, or null.
 *
 * A session reference is prose, so it never opens:
 * - in a slash-command draft (`/review #topic` keeps its argument text),
 * - inside Markdown code (fenced, indented, inline) or after a backslash,
 * - for a path-like token (`#src/file`), and
 * - in the middle of a word.
 */
export function findSessionReferenceQuery(
  text: string,
  caret: number,
): { query: string; start: number } | null {
  const position = Math.max(0, Math.min(caret, text.length));
  const prefix = text.slice(0, position);
  if (/^\s*\//.test(prefix)) return null;

  const lineStart = prefix.lastIndexOf("\n") + 1;
  const match = /(?:^|\s)#([^\s#]*)$/.exec(prefix.slice(lineStart));
  if (!match) return null;

  const hashIndex = lineStart + match.index + match[0].indexOf("#");
  const query = match[1];
  if (query.includes("/") || query.includes("\\")) return null;
  if (isBackslashEscaped(text, hashIndex)) return null;
  if (sessionReferenceProtection(prefix)[hashIndex]) return null;
  return { query, start: hashIndex };
}
