/**
 * The line as Markdown sees it: blockquote and list-container prefixes removed.
 * A fence nested in `> ~ ` or `- ``` ` is still code, and expanding a token
 * inside it would disclose the quoted session to the model.
 */
function containerContent(line: string): string {
  let rest = line;
  for (;;) {
    const quote = /^ {0,3}> ?/.exec(rest);
    if (!quote) break;
    rest = rest.slice(quote[0].length);
  }
  const list = /^ {0,3}(?:[-*+]|\d{1,9}[.)])\s+/.exec(rest);
  return list ? rest.slice(list[0].length) : rest;
}

/** Small Markdown lexical mask, shared by expansion and display (no Node dependencies). */
export function sessionReferenceProtection(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  let fence: { char: string; length: number } | null = null;
  let offset = 0;
  for (const line of text.split(/(?<=\n)/)) {
    const content = containerContent(line);
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(content);
    if (fence) {
      mask.fill(1, offset, offset + line.length);
      if (marker && marker[1][0] === fence.char && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    } else if (marker && (marker[1][0] !== "`" || !marker[2].includes("`"))) {
      fence = { char: marker[1][0], length: marker[1].length };
      mask.fill(1, offset, offset + line.length);
    } else if (/^(?: {4}| {0,3}\t)/.test(content)) {
      mask.fill(1, offset, offset + line.length);
    }
    offset += line.length;
  }
  const ticks = /`+/g;
  let match: RegExpExecArray | null;
  while ((match = ticks.exec(text))) {
    if (mask[match.index] || isBackslashEscaped(text, match.index)) continue;
    const start = match.index;
    const length = match[0].length;
    const search = new RegExp("`+", "g");
    search.lastIndex = ticks.lastIndex;
    let end: RegExpExecArray | null;
    while ((end = search.exec(text))) {
      if (mask[end.index] || /\n[ \t]*\n/.test(text.slice(ticks.lastIndex, end.index))) break;
      if (end[0].length !== length) continue;
      mask.fill(1, start, search.lastIndex);
      ticks.lastIndex = search.lastIndex;
      break;
    }
  }
  return mask;
}

export function isBackslashEscaped(text: string, index: number): boolean {
  let count = 0;
  while (index > 0 && text[--index] === "\\") count++;
  return count % 2 === 1;
}
