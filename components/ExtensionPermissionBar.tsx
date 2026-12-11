"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { X } from "lucide-react";
import type { ExtensionUiRequest } from "@/lib/types";
import { useI18n } from "@/hooks/useI18n";

type PermissionRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;

export type ExtensionPermissionResponse =
  | { value: string }
  | { confirmed: boolean }
  | { cancelled: true };

export function ExtensionPermissionBar({
  request,
  onRespond,
}: {
  request: PermissionRequest;
  onRespond: (request: PermissionRequest, response: ExtensionPermissionResponse) => void;
}) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement>(null);
  const cancelledRef = useRef(false);
  const titleId = useId();
  const [value, setValue] = useState(request.method === "editor" ? request.prefill ?? "" : "");
  const [remaining, setRemaining] = useState<number | null>(null);

  useEffect(() => {
    setValue(request.method === "editor" ? request.prefill ?? "" : "");
  }, [request]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    root.querySelector<HTMLElement>(
      request.method === "select"
        ? ".codex-inline-permission-option"
        : request.method === "editor"
          ? ".codex-inline-permission-editor"
          : ".codex-inline-permission-input",
    )?.focus({ preventScroll: true });
  }, [request.id, request.method]);

  useEffect(() => {
    if (!request.expiresAt) {
      setRemaining(null);
      return;
    }
    const tick = () => setRemaining(Math.max(0, Math.ceil((request.expiresAt! - Date.now()) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [request.expiresAt]);

  useEffect(() => {
    if (remaining !== 0 || cancelledRef.current) return;
    cancelledRef.current = true;
    onRespond(request, { cancelled: true });
  }, [onRespond, remaining, request]);

  const respond = (response: ExtensionPermissionResponse) => {
    if (cancelledRef.current) return;
    if ("cancelled" in response) cancelledRef.current = true;
    onRespond(request, response);
  };

  const submitValue = () => {
    if (request.method === "confirm") respond({ confirmed: true });
    else respond({ value });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      respond({ cancelled: true });
      return;
    }

    if (request.method !== "select") return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea")) return;

    if (/^[1-9]$/.test(event.key)) {
      const option = request.options[Number(event.key) - 1];
      if (option !== undefined) {
        event.preventDefault();
        respond({ value: option });
      }
      return;
    }

    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const options = [...(rootRef.current?.querySelectorAll<HTMLElement>(".codex-inline-permission-option") ?? [])];
    if (options.length === 0) return;
    event.preventDefault();
    const index = options.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "ArrowDown"
      ? (index + 1) % options.length
      : (index <= 0 ? options.length - 1 : index - 1);
    options[next]?.focus();
  };

  return (
    <div
      ref={rootRef}
      className="codex-inline-permission"
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={titleId}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      <div className="codex-inline-permission-heading">
        <div className="codex-inline-permission-title">
          <h2 id={titleId}>{request.title}</h2>
          <span>{t("chat.extensionRequest")}</span>
        </div>
        {remaining !== null && (
          <span className="codex-inline-permission-countdown" title={t("chat.extensionRequest")}>
            {remaining}s
          </span>
        )}
        <button
          type="button"
          className="codex-inline-permission-close"
          aria-label={t("chat.cancel")}
          title={t("chat.cancel")}
          onClick={() => respond({ cancelled: true })}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>

      {"details" in request && request.details ? (
        <div className="codex-inline-permission-details">{request.details}</div>
      ) : null}
      {request.method === "confirm" && <div className="codex-inline-permission-message">{request.message}</div>}

      {request.method === "select" && (
        <div className="codex-inline-permission-options">
          {request.options.map((option, index) => (
            <button
              key={option}
              type="button"
              className="codex-inline-permission-option"
              onClick={() => respond({ value: option })}
            >
              <span className="codex-inline-permission-option-key">{index + 1}</span>
              <span>{option}</span>
            </button>
          ))}
        </div>
      )}

      {request.method === "input" && (
        <input
          className="codex-inline-permission-input"
          value={value}
          placeholder={request.placeholder}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter") submitValue(); }}
        />
      )}

      {request.method === "editor" && (
        <textarea
          className="codex-inline-permission-editor"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") submitValue();
          }}
        />
      )}

      <div className="codex-inline-permission-footer">
        <button type="button" className="codex-dialog-button" onClick={() => respond({ cancelled: true })}>
          {t("chat.cancel")}
        </button>
        {request.method === "confirm" && (
          <button type="button" className="codex-dialog-button" data-variant="primary" onClick={submitValue}>
            {t("chat.confirm")}
          </button>
        )}
        {(request.method === "input" || request.method === "editor") && (
          <button type="button" className="codex-dialog-button" data-variant="primary" onClick={submitValue}>
            {t("chat.submit")}
          </button>
        )}
      </div>
    </div>
  );
}
