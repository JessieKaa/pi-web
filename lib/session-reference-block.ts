import { isBackslashEscaped, sessionReferenceProtection } from "./session-reference-protection";

export type SessionReferenceSegment = {
  kind: "reference";
  title: string;
  id: string;
  path: string;
  cwd: string;
  modified: string;
  messages: number;
  omitted: number;
  body: string;
};
export type SessionReferenceTextSegment = { kind: "text"; text: string };

/** Expansion escapes reserved tag prefixes in the body; show the original text. */
function decodeBody(value: string): string {
  return value.replace(/&lt;(\/?session-reference)/gi, "<$1");
}

function decodeAttribute(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity: string) => (
    { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[entity]!
  ));
}

function openingAttributes(source: string): Omit<SessionReferenceSegment, "kind" | "body"> | null {
  const attributes: Record<string, string> = {};
  const pattern = /\s+([a-z]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let cursor = 0;
  for (const match of source.matchAll(pattern)) {
    if (match.index !== cursor) return null;
    attributes[match[1].toLowerCase()] = decodeAttribute(match[2] ?? match[3]);
    cursor = match.index + match[0].length;
  }
  if (source.slice(cursor).trim() || !attributes.title || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(attributes.id ?? "")) return null;
  const count = (key: string) => /^\d+$/.test(attributes[key] ?? "") ? Number(attributes[key]) : 0;
  return {
    title: attributes.title, id: attributes.id, path: attributes.path ?? "", cwd: attributes.cwd ?? "",
    modified: attributes.modified ?? "", messages: count("messages"), omitted: count("omitted"),
  };
}

/** Remove complete reference blocks before Markdown/sanitize; nested quotes stay in the body. */
export function splitSessionReferenceSegments(text: string): (SessionReferenceTextSegment | SessionReferenceSegment)[] {
  if (!/<session-reference\b/i.test(text)) return [{ kind: "text", text }];
  const segments: (SessionReferenceTextSegment | SessionReferenceSegment)[] = [];
  let protectedChars = sessionReferenceProtection(text);
  let protectionOffset = 0;
  const tags = /<session-reference\b([^<>]*)>|<\/session-reference\s*>/gi;
  let start = 0;
  let opening: { index: number; bodyStart: number; attributes: NonNullable<ReturnType<typeof openingAttributes>> } | null = null;
  let depth = 0;
  for (const match of text.matchAll(tags)) {
    const index = match.index!;
    // The quoted body is plain text, not Markdown. In particular a bounded
    // excerpt may end inside a code fence; that must not hide our closing tag.
    if (!depth && (protectedChars[index - protectionOffset] || isBackslashEscaped(text, index))) continue;
    if (match[1] !== undefined) {
      const attributes = openingAttributes(match[1]);
      if (!attributes) continue;
      if (!depth) opening = { index, bodyStart: index + match[0].length, attributes };
      depth++;
    } else if (depth && opening) {
      depth--;
      if (depth) continue;
      if (opening.index > start) segments.push({ kind: "text", text: text.slice(start, opening.index) });
      segments.push({
        kind: "reference",
        ...opening.attributes,
        body: decodeBody(text.slice(opening.bodyStart, index).replace(/^\n|\n$/g, "")),
      });
      start = index + match[0].length;
      // Code in a quoted transcript cannot change the following prose's scope.
      protectionOffset = start;
      protectedChars = sessionReferenceProtection(text.slice(start));
      opening = null;
    }
  }
  if (start < text.length || !segments.length) segments.push({ kind: "text", text: text.slice(start) });
  return segments;
}
