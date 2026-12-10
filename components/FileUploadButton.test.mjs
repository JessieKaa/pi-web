import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const button = await readFile(new URL("./FileUploadButton.tsx", import.meta.url), "utf8");
const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const messages = await Promise.all(["en", "zh-CN"].map((locale) =>
  readFile(new URL(`../lib/i18n/messages/${locale}.ts`, import.meta.url), "utf8"),
));

test("upload picker is a client-side icon button with a hidden multiple file input", () => {
  assert.match(button, /^"use client"/);
  assert.match(button, /<Upload size=/);
  assert.match(button, /inputRef\.current\?\.click\(\)/);
  assert.match(button, /type="file"\s+multiple\s+hidden/);
});

test("uploads go through the shared client, which owns the multipart details", async () => {
  // The panel and the composer must not keep two upload implementations.
  const client = await readFile(new URL("../lib/attachment-upload.ts", import.meta.url), "utf8");
  assert.match(button, /uploadFilesToDirectory\(files, targetDirectory, \{/);
  assert.doesNotMatch(button, /new FormData\(\)/);
  assert.match(client, /const formData = new FormData\(\)/);
  assert.match(client, /formData\.append\("files", file\)/);
  assert.match(client, /encodeFilePathForApi\(directory\)/);
  assert.match(client, /type: "upload", conflict/);
  const uploadPart = client.slice(client.indexOf("async function postBatch"), client.indexOf("export async function uploadFilesToDirectory"));
  assert.doesNotMatch(uploadPart, /Content-Type/);
  assert.match(client, /joinFilePath\(directory, name\)/);
});

test("409 requires styled confirmation before retrying overwrite and excludes nonReplaceable files", async () => {
  const client = await readFile(new URL("../lib/attachment-upload.ts", import.meta.url), "utf8");
  assert.match(button, /confirmReplace: \(conflicts, nonReplaceable\) => new Promise<boolean>/);
  assert.match(client, /await postBatch\(directory, files, "error"\)[\s\S]*status === 409/);
  assert.match(client, /if \(!replace\) return \{ uploaded, reports, aborted: true \}/);
  assert.match(client, /new Set\(nonReplaceable\)[\s\S]*filter\(\(file\) => !blocked\.has\(file\.name\)\)/);
  assert.match(client, /postBatch\(directory, replaceable, "overwrite"\)/);
  assert.match(button, /<DialogShell\s+size="confirm"/);
  assert.match(button, /backdropDismissible=\{false\}/);
  assert.match(button, /onClose=\{\(\) => resolveConfirmation\(false\)\}/);
  assert.match(button, /onClick=\{\(\) => resolveConfirmation\(true\)\}/);
  assert.doesNotMatch(button, /window\.confirm/);
});

test("picker resets immediately and after every outcome; uploads cannot overlap", () => {
  assert.match(button, /event\.currentTarget\.value = "";\s+void uploadFiles\(files\)/);
  assert.match(button, /finally\s*\{[\s\S]*inputRef\.current\.value = ""/);
  assert.match(button, /if \(disabled \|\| lockedRef\.current \|\| files\.length === 0\) return/);
  assert.match(button, /lockedRef\.current = true/);
  assert.match(button, /lockedRef\.current = false/);
  assert.equal((button.match(/disabled=\{disabled \|\| uploading\}/g) ?? []).length, 2);
  assert.match(button, /aria-busy=\{uploading\}/);
});

test("API errors, partial errors, skipped targets, and size limits are surfaced", async () => {
  const client = await readFile(new URL("../lib/attachment-upload.ts", import.meta.url), "utf8");
  // The client never throws; every failure becomes a report line.
  assert.match(client, /reports\.push\(body\.error \?\? \(text\.trim\(\) \|\| `HTTP \$\{response\.status\}`\)\)/);
  assert.match(client, /for \(const item of body\.errors \?\? \[\]\) reports\.push/);
  assert.match(client, /if \(body\.skipped\?\.length\) reports\.push/);
  assert.match(button, /reports\.push\(\.\.\.result\.reports\.map/);
  assert.match(button, /t\("files\.uploadNonReplaceable"\)/);
  assert.match(button, /onError\?\.\(message\)/);
  assert.match(button, /role="alert"/);
  // The panel keeps its 50MB/100MB contract through the client options.
  assert.match(button, /maxFileBytes: 50 \* 1024 \* 1024/);
  assert.match(button, /maxTotalBytes: 100 \* 1024 \* 1024/);
});

test("AppShell wires active-file/cwd target, shared drop ref, open-first and existing refresh signal", () => {
  assert.match(shell, /uploadDirectoryFor\(activeFileTab\?\.filePath, activeCwd\)/);
  assert.match(shell, /<FileUploadButton[\s\S]*?ref=\{fileUploadRef\}[\s\S]*?directory=\{uploadDirectory \?\? ""\}[\s\S]*?disabled=\{!uploadDirectory\}[\s\S]*?onUploaded=\{handleFilesUploaded\}[\s\S]*?onError=\{setFileUploadError\}/);
  assert.match(shell, /<FileUploadButton[\s\S]*?<button[\s\S]*?onClick=\{\(\) => setRightPanelOpen\(false\)\}/);
  const uploaded = shell.slice(shell.indexOf("const handleFilesUploaded"), shell.indexOf("const handleCloseFileTab"));
  assert.match(uploaded, /setExplorerRefreshKey\(\(key\) => key \+ 1\)/);
  assert.match(uploaded, /if \(paths\[0\]\) handleOpenLinkedFile\(paths\[0\]\)/);
  assert.match(shell, /const handleOpenLinkedFile[\s\S]*?handleOpenFile\(filePath, getFileName\(filePath\)/);
  assert.match(shell, /fileUploadError &&[\s\S]*?role="alert"/);
});

test("panel drag/drop is scoped to non-images and leaves editable targets untouched", () => {
  assert.match(shell, /id="file-panel"\s+onDragEnter=\{handleFileDragOver\}\s+onDragOver=\{handleFileDragOver\}\s+onDragLeave=\{handleFileDragLeave\}\s+onDrop=\{handleFileDrop\}/);
  assert.match(shell, /target\.closest\('input, textarea, \[contenteditable\]/);
  assert.match(shell, /item\.kind === "file" && !item\.type\.startsWith\("image\/"\)/);
  const drop = shell.slice(shell.indexOf("function handleFileDrop"), shell.indexOf("const activeCwdName"));
  assert.match(drop, /if \(!uploadDirectory \|\| isFileDropInput\(event\.target\)\) return/);
  assert.match(drop, /!file\.type\.startsWith\("image\/"\)/);
  assert.match(drop, /if \(files\.length === 0\) return;\s+event\.preventDefault\(\)/);
  assert.match(drop, /fileUploadRef\.current\?\.uploadFiles\(files\)/);
  assert.match(shell, /fileDragOver &&[\s\S]*?role="status"[\s\S]*?pointerEvents: "none"[\s\S]*?files\.uploadDrop/);
  assert.match(shell, /event\.currentTarget\.contains\(event\.relatedTarget\)/);
});

test("both locales append all upload keys as one contiguous block", () => {
  const keys = [...new Set([...button.matchAll(/t\("(files\.upload[^"]+)"\)/g)].map((match) => match[1])), "files.uploadDrop"];
  for (const source of messages) {
    for (const key of keys) assert.ok(source.includes(`"${key}":`), key);
    // Other features may append their own blocks after this one.
    const start = source.indexOf('"files.upload":');
    const endKey = '"files.uploadSkipped":';
    const end = source.indexOf(endKey);
    assert.ok(start > 0 && end > start, "upload block is missing");
    assert.match(source.slice(Math.max(0, start - 160), start), /\/\/[^\n]*\n\s*$/);
  }
});

test("the panel's empty state offers the picker and explains drag-drop", async () => {
  const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  assert.match(shell, /fileUploadRef\.current\?\.openPicker\(\)/);
  assert.match(shell, /disabled=\{!uploadDirectory\}/);
  assert.match(shell, /files\.uploadNeedsCwd/);
  assert.match(shell, /files\.uploadDrop/);
  assert.match(button, /openPicker: \(\) => inputRef\.current\?\.click\(\)/);
});
