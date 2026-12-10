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

test("uploads use multipart files and encode the destination at the API boundary", () => {
  assert.match(button, /const formData = new FormData\(\)/);
  assert.match(button, /formData\.append\("files", file\)/);
  assert.match(button, /encodeFilePathForApi\(targetDirectory\)/);
  assert.match(button, /\?type=upload&conflict=\$\{conflict\}/);
  assert.match(button, /method: "POST",\s+body: formData/);
  assert.doesNotMatch(button, /Content-Type/);
  assert.match(button, /joinFilePath\(targetDirectory, name\)/);
});

test("409 requires styled confirmation before retrying overwrite and excludes nonReplaceable files", () => {
  assert.match(button, /await post\(files, "error"\)[\s\S]*response\.status === 409/);
  assert.match(button, /await new Promise<boolean>[\s\S]*if \(!replace\) return/);
  assert.match(button, /new Set\(nonReplaceable\)[\s\S]*files\.filter\(\(file\) => !blocked\.has\(file\.name\)\)/);
  assert.match(button, /replaceableFiles\.length === 0[\s\S]*post\(replaceableFiles, "overwrite"\)/);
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

test("API errors, partial errors, skipped targets, and size limits are surfaced", () => {
  assert.match(button, /response\.text\(\)/);
  assert.match(button, /throw new Error\(text \|\| t\("files\.uploadFailed"\)\)/);
  assert.match(button, /throw new Error\(result\.data\.error/);
  assert.match(button, /result\.data\.errors/);
  assert.match(button, /reports\.push\(`\$\{t\("files\.uploadNonReplaceable"\)/);
  assert.match(button, /onError\?\.\(message\)/);
  assert.match(button, /role="alert"/);
  assert.match(button, /25 \* 1024 \* 1024/);
  assert.match(button, /100 \* 1024 \* 1024/);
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
