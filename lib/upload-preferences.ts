export type UploadDestination = "contextual" | "project" | "temp";

export const UPLOAD_DESTINATIONS: readonly UploadDestination[] = ["contextual", "project", "temp"];

/** Folder created inside the project for the `project` destination. */
export const PROJECT_UPLOAD_DIR = ".pi-web-uploads";

const STORAGE_KEY = "pi-web:upload-destination";

export function parseUploadDestination(value: unknown): UploadDestination | null {
  return UPLOAD_DESTINATIONS.find((destination) => destination === value) ?? null;
}

/**
 * Where the file panel sends uploads.
 *
 * `contextual` keeps the historical behavior (the open file's folder, else the
 * session cwd). `project` collects everything in one folder inside the project.
 * `temp` keeps throwaway drops out of the repository.
 */
export function readUploadDestination(): UploadDestination {
  if (typeof window === "undefined") return "contextual";
  try {
    return parseUploadDestination(window.localStorage.getItem(STORAGE_KEY)) ?? "contextual";
  } catch {
    return "contextual";
  }
}

export function writeUploadDestination(value: UploadDestination): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, value);
  } catch {
    // Browser storage is best-effort.
  }
}
