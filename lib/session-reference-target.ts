export interface SessionReferenceTarget {
  id: string;
  title: string;
  cwd?: string;
  modified?: string;
}

export const MAX_SESSION_REFERENCES = 8;

export function referenceTitle(target: SessionReferenceTarget): string {
  return target.title.replace(/[\[\]`]/g, " ").replace(/\s+/g, " ").trim() || target.id.slice(0, 8);
}

export function sessionReferenceToken(target: SessionReferenceTarget): string {
  return `[${referenceTitle(target)}](#session:${target.id})`;
}

/** Subagent runs are delegated work, not conversations worth quoting. */
export function isReferenceableSession(session: { sessionRole?: string }): boolean {
  return session.sessionRole !== "subagent";
}

export function canAddSessionReference(targets: readonly SessionReferenceTarget[], id: string): boolean {
  return targets.length < MAX_SESSION_REFERENCES
    && !targets.some((target) => target.id.toLowerCase() === id.toLowerCase());
}

export function withSessionReferences(text: string, targets: readonly SessionReferenceTarget[]): string {
  const unique: SessionReferenceTarget[] = [];
  for (const target of targets) {
    if (canAddSessionReference(unique, target.id)) unique.push(target);
  }
  if (!unique.length) return text;
  const body = text.trimEnd();
  const separator = !body ? "" : /^\/\S+$/.test(body) ? " " : "\n\n";
  return body + separator + unique.map(sessionReferenceToken).join("\n");
}
