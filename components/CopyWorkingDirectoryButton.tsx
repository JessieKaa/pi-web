"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy, X } from "lucide-react";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";

interface CopyWorkingDirectoryButtonProps {
  cwd: string | null;
  contextKey: string;
  mobile: boolean;
}

type CopyStatus = "idle" | "success" | "error";

export function CopyWorkingDirectoryButton({ cwd, contextKey, mobile }: CopyWorkingDirectoryButtonProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<CopyStatus>("idle");
  const requestRef = useRef(0);

  useLayoutEffect(() => {
    requestRef.current += 1;
    setStatus("idle");
    return () => { requestRef.current += 1; };
  }, [contextKey, cwd]);

  useEffect(() => {
    if (status !== "success") return;
    const timer = setTimeout(() => setStatus("idle"), 1500);
    return () => clearTimeout(timer);
  }, [status]);

  const handleCopy = async () => {
    if (!cwd) return;
    const request = ++requestRef.current;
    setStatus("idle");
    try {
      await copyText(cwd);
      if (request === requestRef.current) setStatus("success");
    } catch {
      if (request === requestRef.current) setStatus("error");
    }
  };

  const label = t("workspace.copyDirectory");
  const feedback = status === "success"
    ? t("workspace.directoryCopied")
    : status === "error" ? t("workspace.copyDirectoryFailed") : "";
  const color = status === "success" ? "var(--accent)"
    : status === "error" ? "var(--error)"
      : cwd ? "var(--text-muted)" : "var(--text-dim)";
  const Icon = status === "success" ? Check : status === "error" ? X : Copy;

  return (
    <button
      type="button"
      onClick={() => { void handleCopy(); }}
      disabled={!cwd}
      title={cwd ? `${feedback || label}\n${cwd}` : label}
      aria-label={label}
      data-mobile-toolbar-action={mobile ? "copy-directory" : undefined}
      style={{
        display: "flex", alignItems: "center", justifyContent: "center",
        width: mobile ? 44 : 36, height: "100%", padding: 0,
        background: "none", border: "none",
        borderTop: "2px solid transparent", borderRight: "1px solid var(--border)",
        color, opacity: cwd ? 1 : 0.45,
        cursor: cwd ? "pointer" : "not-allowed", flexShrink: 0,
        transition: "color 0.1s, background 0.1s",
      }}
      onMouseEnter={(event) => {
        if (cwd) event.currentTarget.style.background = "var(--bg-hover)";
      }}
      onMouseLeave={(event) => { event.currentTarget.style.background = "none"; }}
    >
      <Icon size={12} strokeWidth={2} aria-hidden="true" />
      <span className="sr-only" role="status" aria-live="polite">{feedback}</span>
    </button>
  );
}
