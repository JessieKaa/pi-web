import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { uploadDirectoryFor } = await jiti.import("./file-upload-target.ts");

const fileCases = [
  ["/home/me/project/src/index.ts", "/home/me/project/src"],
  ["/file.txt", "/"],
  ["C:\\Users\\me\\project\\file.txt", "C:/Users/me/project"],
  ["D:/file.txt", "D:/"],
  ["\\\\server\\share\\folder\\file.txt", "//server/share/folder"],
  ["/tmp/a%20b/file%23name.txt", "/tmp/a%20b"],
  ["C:\\a%2Fb\\中文 file.txt", "C:/a%2Fb"],
  ["/tmp/中文 空格/file.txt", "/tmp/中文 空格"],
];

test("active file paths select their directory, preserving filesystem escapes", () => {
  for (const [file, directory] of fileCases) {
    assert.equal(uploadDirectoryFor(file, "/fallback"), directory, file);
  }
});

test("no active file selects the cwd", () => {
  for (const file of [null, undefined, ""]) {
    assert.equal(uploadDirectoryFor(file, "/project"), "/project");
    assert.equal(uploadDirectoryFor(file, "C:\\project"), "C:/project");
    assert.equal(uploadDirectoryFor(file, "/"), "/");
    assert.equal(uploadDirectoryFor(file, "\\\\server\\share"), "//server/share");
  }
});

test("neither file nor cwd yields no target", () => {
  assert.equal(uploadDirectoryFor(null, null), null);
  assert.equal(uploadDirectoryFor(undefined, undefined), null);
  assert.equal(uploadDirectoryFor("", ""), null);
});

test("relative, URL, and drive-relative paths never become upload directories", () => {
  const invalid = ["file.txt", "src/file.txt", "./file.txt", "../file.txt", "C:file.txt", "C:", "~/file.txt", "https://host/file.txt", "home%2Fme%2Ffile.txt", "\\file.txt"];
  for (const file of invalid) {
    for (const cwd of [undefined, ...invalid]) {
      assert.equal(uploadDirectoryFor(file, cwd), null, `${file}, ${cwd}`);
    }
    assert.equal(uploadDirectoryFor(file, "/fallback"), "/fallback");
  }
});

test("directory-like file paths fall back to cwd", () => {
  assert.equal(uploadDirectoryFor("/project/folder/", "/fallback"), "/fallback");
  assert.equal(uploadDirectoryFor("C:\\folder\\", undefined), null);
});
