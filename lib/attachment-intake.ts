/**
 * Attachment intake for the composer.
 *
 * Two very different payloads share one button:
 * - images go inline as base64 so the model can actually see them;
 * - everything else is uploaded to a directory and referenced as `@path`, which
 *   the model reads with its `read` tool instead of burning context on a file
 *   that may be megabytes of text.
 */

export type AttachmentKind = "image" | "file";

/** Matches the server's per-file ceiling (`MAX_UPLOAD_FILE_BYTES`). */
export const MAX_ATTACHMENT_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_ATTACHMENT_COUNT = 10;

/**
 * A `File` whose MIME type says nothing (some pickers and browsers send an empty
 * type) is still an image when the extension is one — and vice versa for files
 * that were typed `image/*` but are not really images.
 */
const IMAGE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "heic", "heif", "ico", "tif", "tiff",
]);

export function attachmentExtension(name: string): string {
  const match = /\.([A-Za-z0-9]+)$/.exec(name.trim());
  return match ? match[1].toLowerCase() : "";
}

export function classifyAttachment(file: { name: string; type?: string }): AttachmentKind {
  if ((file.type ?? "").toLowerCase().startsWith("image/")) return "image";
  return IMAGE_EXTENSIONS.has(attachmentExtension(file.name)) ? "image" : "file";
}

export interface RejectedAttachment {
  name: string;
  reason: "tooLarge" | "tooMany" | "emptyName";
}

export interface PartitionedAttachments {
  images: File[];
  uploads: File[];
  rejected: RejectedAttachment[];
  /** `false` when nothing can be attached at all (no cwd for uploads, etc.). */
  rejectedAll: boolean;
}

/**
 * Split a drop/pick into inline images and files to upload, dropping the ones
 * over the size or count budget. `imageSlots`/`fileSlots` are what is left after
 * the attachments already in the composer.
 */
export function partitionAttachments(
  files: readonly File[],
  options: { imageSlots?: number; fileSlots?: number; maxBytes?: number } = {},
): PartitionedAttachments {
  const maxBytes = options.maxBytes ?? MAX_ATTACHMENT_FILE_BYTES;
  let imageSlots = Math.max(0, options.imageSlots ?? MAX_ATTACHMENT_COUNT);
  let fileSlots = Math.max(0, options.fileSlots ?? MAX_ATTACHMENT_COUNT);
  const images: File[] = [];
  const uploads: File[] = [];
  const rejected: RejectedAttachment[] = [];

  for (const file of files) {
    if (!file.name?.trim()) {
      rejected.push({ name: file.name ?? "", reason: "emptyName" });
      continue;
    }
    if (file.size > maxBytes) {
      rejected.push({ name: file.name, reason: "tooLarge" });
      continue;
    }
    if (classifyAttachment(file) === "image") {
      if (imageSlots <= 0) rejected.push({ name: file.name, reason: "tooMany" });
      else { images.push(file); imageSlots -= 1; }
      continue;
    }
    if (fileSlots <= 0) rejected.push({ name: file.name, reason: "tooMany" });
    else { uploads.push(file); fileSlots -= 1; }
  }

  return { images, uploads, rejected, rejectedAll: images.length === 0 && uploads.length === 0 };
}

export interface AttachmentReference {
  /** Path as written after `@`. */
  value: string;
  /** Absolute filesystem path. */
  absolutePath: string;
  /** `true` when the file lives outside the session cwd (temp uploads). */
  outsideCwd: boolean;
}

/**
 * Turn an uploaded absolute path into what goes after `@`. Anything inside the
 * session cwd becomes relative, so the reference keeps working after the folder
 * moves; a temp upload has to stay absolute.
 */
export function attachmentReference(absolutePath: string, cwd: string | null | undefined): AttachmentReference {
  // Trailing separators are stripped on both sides so "/repo/" equals "/repo".
  const target = absolutePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const root = cwd?.replace(/\\/g, "/").replace(/\/+$/, "") ?? "";
  if (!root) return { value: target, absolutePath: target, outsideCwd: true };
  // Compare with a path separator so /a/bc is not treated as inside /a/b.
  if (target === root) return { value: ".", absolutePath: target, outsideCwd: false };
  if (target.startsWith(`${root}/`)) {
    return { value: target.slice(root.length + 1), absolutePath: target, outsideCwd: false };
  }
  return { value: target, absolutePath: target, outsideCwd: true };
}

/** One uploaded file held as a composer chip until the message is sent. */
export interface AttachedFile {
  /** Stable identity for React keys and chip removal. */
  id: string;
  /** Bare file name, as written on disk. */
  name: string;
  /** Directory the file was written to (absolute). */
  directory: string;
  /** Absolute path of the written file. */
  path: string;
  /** Value written after `@` when the message is sent. */
  reference: string;
}

export function canAddAttachmentFile(files: readonly AttachedFile[], path: string): boolean {
  return !files.some((file) => file.path === path);
}

function referenceToken(reference: string): string {
  return reference.includes(" ") ? `@"${reference}"` : `@${reference}`;
}

/**
 * The message as sent: the user's text, then one `@path` per attached file, the
 * same shape the composer used to insert inline. Files already mentioned in the
 * text are not appended twice.
 */
export function withAttachmentReferences(text: string, files: readonly AttachedFile[]): string {
  const body = text.trimEnd();
  const appended: string[] = [];
  for (const file of files) {
    if (!file.reference.trim()) continue;
    if (body.includes(`@${file.reference}`) || appended.includes(file.reference)) continue;
    appended.push(file.reference);
  }
  if (!appended.length) return text;
  const tokens = appended.map(referenceToken).join(" ");
  return body ? `${body} ${tokens}` : tokens;
}

/** Remove the given references from the composer text, matching the exact token. */
export function stripAttachmentReferences(text: string, values: readonly string[]): string {
  let next = text;
  for (const value of values) {
    if (!value) continue;
    const quoted = value.includes(" ");
    const token = quoted ? `@"${value}"` : `@${value}`;
    // Drop the token plus the single space buildAtMentionTexts adds after it.
    next = next.split(`${token} `).join("").split(token).join("");
  }
  return next.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+$/gm, "");
}
