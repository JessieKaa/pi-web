/**
 * Browser-side upload plumbing shared by the file panel and the composer.
 *
 * Both places upload through `POST /api/files/<dir>?type=upload&conflict=…`, hit
 * the same 409 conflict report, and need the same replace-confirmation flow.
 * Keeping one implementation stops the two call sites from drifting apart.
 */

import { encodeFilePathForApi, joinFilePath } from "./file-paths";

export interface UploadedFile {
  name: string;
  /** Directory the file was written to (absolute). */
  directory: string;
  /** Absolute path of the written file. */
  path: string;
  size: number;
}

export interface UploadBatchResult {
  uploaded: UploadedFile[];
  /** Human-readable lines for the composer's error strip. */
  reports: string[];
  /** `true` when the user declined the replace prompt. */
  aborted: boolean;
}

export interface UploadBatchOptions {
  /** Asked when one or more files already exist. Returning `false` aborts. */
  confirmReplace?: (conflicts: string[], nonReplaceable: string[]) => Promise<boolean>;
  /** Reject payloads the server will refuse; keeps the error local. */
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

interface UploadResponseBody {
  uploaded?: string[];
  skipped?: string[];
  errors?: { name: string; error: string }[];
  error?: string;
  conflicts?: string[];
  nonReplaceable?: string[];
}

/** `GET /api/upload-directory` resolves *and creates* the target folder. */
export async function resolveUploadDirectory(options: {
  cwd: string;
  mode: "contextual" | "project" | "temp";
  file?: string | null;
}): Promise<{ directory: string } | { error: string }> {
  const query = new URLSearchParams({ cwd: options.cwd, mode: options.mode });
  if (options.file) query.set("file", options.file);
  try {
    const response = await fetch(`/api/upload-directory?${query.toString()}`);
    const body = await response.json().catch(() => null) as { directory?: string; error?: string } | null;
    if (!response.ok || !body?.directory) {
      return { error: body?.error ?? `HTTP ${response.status}` };
    }
    return { directory: body.directory };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

async function postBatch(
  directory: string,
  files: readonly File[],
  conflict: "error" | "overwrite",
): Promise<{ response: Response; body: UploadResponseBody; text: string }> {
  const formData = new FormData();
  for (const file of files) formData.append("files", file);
  const query = new URLSearchParams({ type: "upload", conflict });
  const response = await fetch(`/api/files/${encodeFilePathForApi(directory)}?${query.toString()}`, {
    method: "POST",
    body: formData,
  });
  const text = await response.text();
  let body: UploadResponseBody = {};
  try {
    body = JSON.parse(text) as UploadResponseBody;
  } catch {
    // A non-JSON body is surfaced verbatim through `text` below.
  }
  return { response, body, text };
}

/**
 * Upload one batch of files into `directory`.
 *
 * A 409 means "these names already exist": the user is asked once, then the
 * replaceable ones are re-sent with `conflict=overwrite`.
 */
export async function uploadFilesToDirectory(
  files: readonly File[],
  directory: string,
  options: UploadBatchOptions = {},
): Promise<UploadBatchResult> {
  const uploaded: UploadedFile[] = [];
  const reports: string[] = [];
  if (files.length === 0) return { uploaded, reports, aborted: false };

  const maxFileBytes = options.maxFileBytes ?? 50 * 1024 * 1024;
  const maxTotalBytes = options.maxTotalBytes ?? 100 * 1024 * 1024;
  const oversized = files.filter((file) => file.size > maxFileBytes);
  if (oversized.length) {
    reports.push(`${oversized.map((file) => file.name).join(", ")}: ${Math.round(maxFileBytes / (1024 * 1024))}MB limit`);
    return { uploaded, reports, aborted: false };
  }
  if (files.reduce((total, file) => total + file.size, 0) > maxTotalBytes) {
    reports.push(`${Math.round(maxTotalBytes / (1024 * 1024))}MB per request`);
    return { uploaded, reports, aborted: false };
  }

  let attempt = await postBatch(directory, files, "error");
  if (attempt.response.status === 409) {
    const conflicts = attempt.body.conflicts ?? [];
    const nonReplaceable = attempt.body.nonReplaceable ?? [];
    if (nonReplaceable.length) reports.push(`Not replaceable: ${nonReplaceable.join(", ")}`);
    const replace = options.confirmReplace ? await options.confirmReplace(conflicts, nonReplaceable) : false;
    if (!replace) return { uploaded, reports, aborted: true };
    const blocked = new Set(nonReplaceable);
    const replaceable = files.filter((file) => !blocked.has(file.name));
    if (!replaceable.length) return { uploaded, reports, aborted: false };
    attempt = await postBatch(directory, replaceable, "overwrite");
  }

  const { response, body, text } = attempt;
  if (!response.ok) {
    reports.push(body.error ?? (text.trim() || `HTTP ${response.status}`));
    return { uploaded, reports, aborted: false };
  }
  for (const item of body.errors ?? []) reports.push(`${item.name}: ${item.error}`);
  if (body.skipped?.length) reports.push(`Skipped: ${body.skipped.join(", ")}`);
  for (const name of body.uploaded ?? []) {
    uploaded.push({
      name,
      directory,
      path: joinFilePath(directory, name),
      size: files.find((file) => file.name === name)?.size ?? 0,
    });
  }
  return { uploaded, reports, aborted: false };
}

/**
 * Delete files this composer just uploaded (the undo affordance). The server
 * only accepts bare file names inside `directory`, so a crafted name cannot
 * reach outside it.
 */
export async function undoUploadedFiles(
  directory: string,
  names: readonly string[],
): Promise<{ removed: string[]; reports: string[] }> {
  if (!names.length) return { removed: [], reports: [] };
  try {
    const response = await fetch(`/api/files/${encodeFilePathForApi(directory)}?type=upload-undo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ names: [...names] }),
    });
    const body = await response.json().catch(() => null) as
      { removed?: string[]; skipped?: string[]; error?: string } | null;
    if (!response.ok) return { removed: [], reports: [body?.error ?? `HTTP ${response.status}`] };
    const reports = body?.skipped?.length ? [`Not removed: ${body.skipped.join(", ")}`] : [];
    return { removed: body?.removed ?? [], reports };
  } catch (error) {
    return { removed: [], reports: [error instanceof Error ? error.message : String(error)] };
  }
}
