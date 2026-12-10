import { createHash } from "crypto";
import { mkdirSync, statSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, isAbsolute, join, resolve } from "path";
import { allowFileRoot, getAllowedFileRoots, isFilePathAllowed } from "@/lib/file-access";
import { isApiRequestAllowed } from "@/lib/request-security";
import { PROJECT_UPLOAD_DIR, parseUploadDestination, type UploadDestination } from "@/lib/upload-preferences";

export const runtime = "nodejs";

const TEMP_UPLOAD_DIR = "pi-web-uploads";

/** One temp folder per project, so two repositories never mix their drops. */
function tempUploadDirectory(cwd: string): string {
  const slug = basename(cwd).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
  const digest = createHash("sha1").update(cwd).digest("hex").slice(0, 8);
  return join(tmpdir(), TEMP_UPLOAD_DIR, `${slug}-${digest}`);
}

function resolveDirectory(mode: UploadDestination, cwd: string, file: string | null): string {
  if (mode === "project") return join(cwd, PROJECT_UPLOAD_DIR);
  if (mode === "temp") return tempUploadDirectory(cwd);
  // contextual: an open file's folder, else the session cwd.
  if (file && isAbsolute(file)) {
    const directory = dirname(file);
    if (directory !== file) return directory;
  }
  return cwd;
}

// GET /api/upload-directory?cwd=…&mode=contextual|project|temp&file=…
// Resolves (and creates) the folder the file panel should upload into. Temp
// destinations are allow-listed here so the uploaded files stay readable through
// /api/files in this process.
export async function GET(request: Request) {
  if (!isApiRequestAllowed(request)) {
    return Response.json({ error: "Untrusted API request" }, { status: 403 });
  }

  const params = new URL(request.url).searchParams;
  const mode = parseUploadDestination(params.get("mode"));
  if (!mode) {
    return Response.json({ error: "mode must be contextual, project, or temp" }, { status: 400 });
  }

  const requestedCwd = params.get("cwd");
  if (!requestedCwd) return Response.json({ error: "cwd is required" }, { status: 400 });
  const cwd = resolve(requestedCwd);

  let cwdStat;
  try {
    cwdStat = statSync(cwd);
  } catch {
    return Response.json({ error: `Directory does not exist: ${requestedCwd}` }, { status: 400 });
  }
  if (!cwdStat.isDirectory()) {
    return Response.json({ error: `Not a directory: ${requestedCwd}` }, { status: 400 });
  }

  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(cwd, allowedRoots)) {
    return Response.json({ error: "Access denied" }, { status: 403 });
  }

  const file = params.get("file");
  const directory = resolveDirectory(mode, cwd, file && isFilePathAllowed(file, allowedRoots) ? file : null);

  try {
    mkdirSync(directory, { recursive: true });
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500 });
  }
  if (!statSync(directory).isDirectory()) {
    return Response.json({ error: `Upload target is not a directory: ${directory}` }, { status: 400 });
  }

  // A temp destination lives outside every project root, so allow it for reads.
  allowFileRoot(directory);
  return Response.json({ mode, directory });
}
