"use client";

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Upload } from "lucide-react";
import { useI18n } from "@/hooks/useI18n";
import { uploadFilesToDirectory } from "@/lib/attachment-upload";
import { DialogShell } from "./DialogShell";

type FileUploadButtonProps = {
  directory: string;
  onUploaded: (paths: string[]) => void;
  onError?: (message: string) => void;
  disabled?: boolean;
};

export type FileUploadButtonHandle = {
  uploadFiles: (files: File[]) => Promise<void>;
  /** Open the picker — used by the panel's empty state, which has no tab bar button. */
  openPicker: () => void;
};

type Confirmation = {
  conflicts: string[];
  nonReplaceable: string[];
  resolve: (replace: boolean) => void;
};

// The ref lets panel drops use exactly the same upload/confirmation flow as the picker.
export const FileUploadButton = forwardRef<FileUploadButtonHandle, FileUploadButtonProps>(function FileUploadButton({
  directory, onUploaded, onError, disabled = false,
}, ref) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const lockedRef = useRef(false);
  const confirmationRef = useRef<Confirmation | null>(null);
  const [uploading, setUploading] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => () => confirmationRef.current?.resolve(false), []);

  function resolveConfirmation(replace: boolean) {
    confirmationRef.current?.resolve(replace);
    confirmationRef.current = null;
    setConfirmation(null);
  }

  async function uploadFiles(files: File[]) {
    if (disabled || lockedRef.current || files.length === 0) return;
    lockedRef.current = true;
    setUploading(true);
    setError(null);
    const targetDirectory = directory;
    const reports: string[] = [];

    try {
      const result = await uploadFilesToDirectory(files, targetDirectory, {
        maxFileBytes: 50 * 1024 * 1024,
        maxTotalBytes: 100 * 1024 * 1024,
        confirmReplace: (conflicts, nonReplaceable) => new Promise<boolean>((resolve) => {
          const pending = { conflicts, nonReplaceable, resolve };
          confirmationRef.current = pending;
          setConfirmation(pending);
        }),
      });
      reports.push(...result.reports.map((report) => {
        if (report.startsWith("Not replaceable: ")) return `${t("files.uploadNonReplaceable")} ${report.slice("Not replaceable: ".length)}`;
        if (report.startsWith("Skipped: ")) return `${t("files.uploadSkipped")} ${report.slice("Skipped: ".length)}`;
        if (report === "100MB per request") return t("files.uploadTotalLimit");
        return report;
      }));
      const paths = result.uploaded.map((file) => file.path);
      if (paths.length) onUploaded(paths);
    } catch (cause) {
      reports.push(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (reports.length) {
        const message = reports.join("\n");
        setError(message);
        onError?.(message);
      }
      if (inputRef.current) inputRef.current.value = "";
      lockedRef.current = false;
      setUploading(false);
    }
  }

  useImperativeHandle(ref, () => ({ uploadFiles, openPicker: () => inputRef.current?.click() }));

  return (
    <>
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={disabled || uploading}
        title={uploading ? t("files.uploadInProgress") : t("files.upload")}
        aria-label={t("files.upload")}
        aria-busy={uploading}
        style={{ display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, width: 44, height: "100%", padding: 0, border: "none", borderLeft: "1px solid var(--border)", background: "none", color: "var(--text-muted)", cursor: disabled || uploading ? "default" : "pointer", opacity: disabled || uploading ? 0.5 : 1 }}
      >
        <Upload size={16} strokeWidth={2} aria-hidden="true" />
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        disabled={disabled || uploading}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          void uploadFiles(files);
        }}
      />
      {error && !onError && <div role="alert" className="codex-dialog-error">{error}</div>}
      {confirmation && (
        <DialogShell
          size="confirm"
          title={t("files.uploadReplaceTitle")}
          onClose={() => resolveConfirmation(false)}
          backdropDismissible={false}
          footer={(
            <>
              <button type="button" className="codex-dialog-button" onClick={() => resolveConfirmation(false)}>{t("files.uploadCancel")}</button>
              <button type="button" className="codex-dialog-button" data-variant="primary" onClick={() => resolveConfirmation(true)}>{t("files.uploadReplace")}</button>
            </>
          )}
        >
          <p>{t("files.uploadReplaceBody")}</p>
          <code className="codex-dialog-inset" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{confirmation.conflicts.join("\n")}</code>
          {confirmation.nonReplaceable.length > 0 && (
            <p role="alert">{t("files.uploadNonReplaceable")} {confirmation.nonReplaceable.join(", ")}</p>
          )}
        </DialogShell>
      )}
    </>
  );
});
