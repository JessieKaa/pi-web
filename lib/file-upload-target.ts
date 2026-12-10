import { getFileDirectory, normalizeFilePathSlashes } from "./file-paths";

function absolutePath(value: string | null | undefined): string | null {
  if (!value) return null;
  const normalized = normalizeFilePathSlashes(value);
  // UNC shares lose their network-root identity in the /api/files path
  // reconstruction, so refuse them instead of uploading to a different place.
  if (normalized.startsWith("//")) return null;
  return normalized.startsWith("/") || /^[a-zA-Z]:\//.test(normalized) ? normalized : null;
}

/** Filesystem paths, not URL paths: preserve percent escapes and encode only at the API boundary. */
export function uploadDirectoryFor(
  activeFilePath: string | null | undefined,
  cwd: string | null | undefined,
): string | null {
  const filePath = absolutePath(activeFilePath);
  if (filePath && !filePath.endsWith("/")) {
    const directory = absolutePath(getFileDirectory(filePath));
    if (directory) return directory;
  }
  return absolutePath(cwd);
}
