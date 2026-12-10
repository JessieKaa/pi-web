"use client";

import { memo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import { plantumlSvgUrl } from "@/lib/plantuml";

interface PlantumlBlockProps {
  code: string;
  isStreaming?: boolean;
}

type RenderRequest = {
  url: string;
  attempt: number;
  status: "loading" | "ready" | "error";
};

// A different source needs a fresh click, never consent inherited from an old diagram.
export const PlantumlBlock = memo(function PlantumlBlock(props: PlantumlBlockProps) {
  return <PlantumlContent key={props.code} {...props} />;
});

function PlantumlContent({ code, isStreaming }: PlantumlBlockProps) {
  const { t } = useI18n();
  const [request, setRequest] = useState<RenderRequest | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const previewVisible = request !== null && !isStreaming;

  const render = () => {
    if (isStreaming || !code.trim()) return;
    // Only a user click may construct a remote image URL. No effects or prefetches.
    setRequest({ url: plantumlSvgUrl(code), attempt: (request?.attempt ?? 0) + 1, status: "loading" });
  };

  const copy = () => {
    copyText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {
      // Leave the button unchanged when clipboard access is unavailable.
    });
  };

  return (
    <div className="markdown-code-block">
      <div className="markdown-code-header">
        <span className="markdown-code-lang">plantuml</span>
        <div className="markdown-code-actions">
          {!previewVisible && (
            <button
              type="button"
              className="markdown-code-action"
              onClick={render}
              disabled={isStreaming || !code.trim()}
              title={isStreaming ? t("i18n.previewAfterStreaming") : undefined}
            >
              {t("plantuml.render")}
            </button>
          )}
          {previewVisible && (
            <button
              type="button"
              className="markdown-code-action"
              aria-expanded={showSource}
              onClick={() => setShowSource((value) => !value)}
            >
              {showSource ? t("plantuml.hideSource") : t("plantuml.showSource")}
            </button>
          )}
          <button type="button" className="markdown-code-action" onClick={copy}>
            {copied ? t("i18n.copied") : t("i18n.copy")}
          </button>
        </div>
      </div>
      <div style={{ padding: "8px 13px", color: "var(--text-muted)", fontSize: "var(--text-meta)" }}>
        {t("plantuml.privacyNote")}
      </div>
      {(!previewVisible || showSource) && (
        <pre style={{ margin: 0, padding: "11px 13px", overflowX: "auto", fontSize: "var(--text-ui)", lineHeight: "var(--leading-prose)" }}>
          <code style={{ fontFamily: "var(--font-mono)" }}>{code}</code>
        </pre>
      )}
      {previewVisible && (
        <div style={{ padding: 12, overflowX: "auto" }}>
          {request.status === "loading" && <div role="status">{t("plantuml.loading")}</div>}
          {request.status === "error" ? (
            <div role="alert">
              {t("plantuml.error")}{" "}
              <button type="button" className="markdown-code-action" onClick={render}>
                {t("plantuml.retry")}
              </button>
            </div>
          ) : (
            <img
              key={request.attempt}
              src={request.url}
              alt={t("plantuml.diagram")}
              referrerPolicy="no-referrer"
              style={{ display: request.status === "ready" ? "block" : "none", maxWidth: "100%" }}
              onLoad={() => setRequest((value) => value && { ...value, status: "ready" })}
              onError={() => setRequest((value) => value && { ...value, status: "error" })}
            />
          )}
        </div>
      )}
    </div>
  );
}
