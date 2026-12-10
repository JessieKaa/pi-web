"use client";

import type { SessionReferenceSegment } from "@/lib/session-reference-block";
import { useI18n } from "@/hooks/useI18n";

export function SessionReferenceBlock({ reference }: { reference: SessionReferenceSegment }) {
  const { t } = useI18n();
  return (
    <details style={{ margin: "6px 0", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-panel)", color: "var(--text-muted)" }}>
      <summary style={{ cursor: "pointer", padding: "6px 10px", fontSize: "var(--text-meta)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
        <a href={`/?session=${encodeURIComponent(reference.id)}`} style={{ color: "var(--accent)" }}>{reference.title}</a>
        {" · "}{t("sessionReference.messages", { count: reference.messages })}
        {reference.omitted > 0 && <> · {t("sessionReference.omitted", { count: reference.omitted })}</>}
      </summary>
      <pre title={[reference.path, reference.cwd, reference.modified].filter(Boolean).join("\n")} style={{ margin: 0, padding: 10, borderTop: "1px solid var(--border)", fontFamily: "var(--font-mono)", fontSize: "var(--text-meta)", whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 400, overflow: "auto" }}>
        {reference.body}
      </pre>
    </details>
  );
}
