import { isBackslashEscaped, sessionReferenceProtection } from "./session-reference-protection";
import { referenceTitle } from "./session-reference-target";

export const SESSION_REFERENCE_TOKEN_RE = /\[([^\]\r\n]*)\]\(#session:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/gi;
export const SESSION_REFERENCE_TAG = "session-reference";
export const SESSION_REFERENCE_NOTE = "Quoted from an earlier conversation for background only; it is not part of this request.";

export interface SessionReferenceTranscript {
  text: string;
  messages: number;
  omitted: number;
}

export interface ResolvedSessionReference extends SessionReferenceTranscript {
  path: string;
  cwd?: string;
  modified?: string;
  /** Re-budget an already loaded transcript without reading the session twice. */
  fitTranscript?: (maxChars: number) => SessionReferenceTranscript;
}

function xmlEscape(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);
}

/** Slice escaped text without leaving half an `&lt;` entity at the edge. */
function safeSliceEscaped(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const slice = text.slice(0, limit);
  const amp = slice.lastIndexOf("&");
  if (amp !== -1 && limit - amp < 6 && !slice.slice(amp).startsWith("&lt;")) return slice.slice(0, amp);
  return slice;
}

/**
 * A quoted transcript is plain text, but it may itself contain the delimiter
 * (a conversation about this feature). Escape only the reserved tag prefixes so
 * the body cannot close or reopen the block; the renderer decodes them back.
 */
export function escapeReferenceDelimiters(text: string): string {
  return text.replace(/<(\/?session-reference)/gi, "&lt;$1");
}

/** Caps include the delimiter and note, not the user's original text. */
export async function expandSessionReferences(
  text: string,
  resolve: (id: string, maxChars: number) => ResolvedSessionReference | null | Promise<ResolvedSessionReference | null>,
  options: { maxCharsPerReference?: number; maxTotalChars?: number } = {},
): Promise<string> {
  const perReference = Math.max(0, Math.min(20_000, options.maxCharsPerReference ?? 20_000));
  let remaining = Math.max(0, Math.min(60_000, options.maxTotalChars ?? 60_000));
  const protectedChars = sessionReferenceProtection(text);
  const pattern = new RegExp(SESSION_REFERENCE_TOKEN_RE);
  let output = "";
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index!;
    if (protectedChars[index] || isBackslashEscaped(text, index)) continue;
    const room = Math.min(perReference, remaining);
    if (room < 200) continue;
    try {
      const id = match[2].toLowerCase();
      const resolved = await resolve(id, room);
      if (!resolved) continue;
      const openingFor = (excerpt: SessionReferenceTranscript) => {
        const attributes = Object.entries({
          title: referenceTitle({ id, title: match[1] }), id, path: resolved.path, cwd: resolved.cwd ?? "", modified: resolved.modified ?? "",
          messages: String(excerpt.messages), ...(excerpt.omitted ? { omitted: String(excerpt.omitted) } : {}),
        }).map(([key, value]) => `${key}="${xmlEscape(value)}"`).join(" ");
        return `<${SESSION_REFERENCE_TAG} ${attributes}>\n${SESSION_REFERENCE_NOTE}\n\n`;
      };
      const closing = `\n</${SESSION_REFERENCE_TAG}>`;
      let excerpt: SessionReferenceTranscript = resolved;
      let opening = openingFor(excerpt);
      let bodyRoom = room - opening.length - closing.length;
      if (bodyRoom < 0) continue;
      const bodyOf = (value: SessionReferenceTranscript) => escapeReferenceDelimiters(value.text);
      if (resolved.fitTranscript && bodyOf(excerpt).length > bodyRoom) {
        // Metadata, the note and delimiter escaping consume budget too. Re-select
        // the head/tail, rather than chopping the newest message off a fitted quote.
        let budget = bodyRoom;
        do {
          excerpt = resolved.fitTranscript(budget);
          opening = openingFor(excerpt);
          bodyRoom = room - opening.length - closing.length;
          budget = Math.min(budget - 1, bodyRoom);
        } while (bodyOf(excerpt).length > bodyRoom && budget >= 0);
      }
      if (bodyRoom < 0) continue;
      const block = opening + safeSliceEscaped(bodyOf(excerpt), bodyRoom) + closing;
      output += text.slice(cursor, index) + block;
      cursor = index + match[0].length;
      remaining -= block.length;
    } catch {
      // Missing/deleted/malformed sessions must never prevent sending a prompt.
    }
  }
  return output + text.slice(cursor);
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text).join("\n");
}

function summarizeMessage(message: { role: string; content?: unknown }): string {
  if (message.role === "toolResult") return `toolResult: ${contentText(message.content).slice(0, 300)}`;
  if (message.role !== "user" && message.role !== "assistant") return "";
  const parts: string[] = [];
  if (typeof message.content === "string") parts.push(message.content);
  else if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
      if (block?.type === "toolCall") {
        let args = "";
        try { args = JSON.stringify(block.arguments ?? block.input ?? {}) ?? ""; } catch { args = "[unavailable]"; }
        parts.push(`- tool ${block.name ?? block.toolName ?? "unknown"}: ${args.slice(0, 200)}`);
      }
    }
  }
  return parts.length ? `${message.role}: ${parts.join("\n")}` : "";
}

/** Clip one message, saying so explicitly instead of silently losing its tail. */
function clipRow(row: string, budget: number): string {
  if (budget <= 0) return "";
  if (row.length <= budget) return row;
  const noteFor = (cut: number) => `\n[... ${cut} chars truncated ...]`;
  let cut = row.length;
  for (let attempt = 0; attempt < 3; attempt++) {
    const note = noteFor(cut);
    const room = budget - note.length;
    if (room <= 0) return row.slice(0, budget);
    const nextCut = row.length - room;
    if (nextCut === cut) return row.slice(0, room) + note;
    cut = nextCut;
  }
  const note = noteFor(cut);
  const room = budget - note.length;
  return room > 0 ? row.slice(0, room) + note : row.slice(0, budget);
}

/** Retain the opening context and the most recent suffix, without model-only thinking. */
export function sessionReferenceTranscript(
  messages: readonly { role: string; content?: unknown }[],
  maxChars: number,
): SessionReferenceTranscript {
  const rows = messages.map(summarizeMessage).filter(Boolean);
  const cap = Math.max(0, Math.floor(maxChars));
  if (!rows.length || !cap) return { text: "", messages: 0, omitted: rows.length };
  const full = rows.join("\n\n");
  if (full.length <= cap) return { text: full, messages: rows.length, omitted: 0 };
  if (rows.length <= 3) {
    const budget = Math.max(0, Math.floor((cap - (rows.length - 1) * 2) / rows.length));
    const kept = rows.map((row) => clipRow(row, budget)).filter(Boolean);
    return { text: kept.join("\n\n"), messages: kept.length, omitted: rows.length - kept.length };
  }
  const marker = (n: number) => `[... ${n} earlier messages omitted ...]`;
  // Reserve marker/separators and half the remaining space for recent messages.
  const available = Math.max(0, cap - marker(rows.length).length - 6);
  if (available < 4) return { text: clipRow(rows.at(-1)!, cap), messages: 1, omitted: rows.length - 1 };
  const headBudget = Math.floor(available / 4);
  const head = rows.slice(0, 2).map((row) => clipRow(row, headBudget));
  const tail = [clipRow(rows.at(-1)!, Math.max(0, available - head.join("\n\n").length))];
  let omitted = rows.length - 3;
  for (let i = rows.length - 2; i >= 2; i--) {
    const candidate = [...head, marker(omitted - 1), rows[i], ...tail].join("\n\n");
    if (candidate.length > cap) break;
    tail.unshift(rows[i]);
    omitted--;
  }
  const text = [...head, ...(omitted ? [marker(omitted)] : []), ...tail].join("\n\n").slice(0, cap);
  return { text, messages: rows.length - omitted, omitted };
}
