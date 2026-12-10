import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  MAX_ATTACHMENT_FILE_BYTES,
  attachmentExtension,
  attachmentReference,
  canAddAttachmentFile,
  classifyAttachment,
  partitionAttachments,
  stripAttachmentReferences,
  withAttachmentReferences,
} = await createJiti(import.meta.url).import("./attachment-intake.ts");

const file = (name, size = 1024, type = "") => ({ name, size, type });

test("MIME type wins, the extension is the fallback", () => {
  assert.equal(classifyAttachment({ name: "a.png", type: "" }), "image");
  assert.equal(classifyAttachment({ name: "a.bin", type: "image/png" }), "image");
  assert.equal(classifyAttachment({ name: "a.JPG", type: "" }), "image");
  assert.equal(classifyAttachment({ name: "a.png", type: "text/csv" }), "image");
  assert.equal(classifyAttachment({ name: "report.csv", type: "text/csv" }), "file");
  assert.equal(classifyAttachment({ name: "Makefile", type: "" }), "file");
  assert.equal(attachmentExtension("no-extension"), "");
  assert.equal(attachmentExtension("dir/file.TXT"), "txt");
});

test("images stay inline, everything else is queued for upload", () => {
  const result = partitionAttachments([
    file("shot.png", 2000, "image/png"),
    file("plan.md", 4000, "text/markdown"),
    file("icon.svg", 100),
  ]);
  assert.deepEqual(result.images.map((f) => f.name), ["shot.png", "icon.svg"]);
  assert.deepEqual(result.uploads.map((f) => f.name), ["plan.md"]);
  assert.deepEqual(result.rejected, []);
  assert.equal(result.rejectedAll, false);
});

test("the size ceiling is 50MB and the count budget is honoured", () => {
  assert.equal(MAX_ATTACHMENT_FILE_BYTES, 50 * 1024 * 1024);
  const result = partitionAttachments([
    file("big.zip", MAX_ATTACHMENT_FILE_BYTES + 1),
    file("exact.zip", MAX_ATTACHMENT_FILE_BYTES),
    file("extra.md"),
  ], { fileSlots: 1 });
  assert.deepEqual(result.uploads.map((f) => f.name), ["exact.zip"]);
  assert.deepEqual(result.rejected, [
    { name: "big.zip", reason: "tooLarge" },
    { name: "extra.md", reason: "tooMany" },
  ]);
});

test("an empty pick rejects everything", () => {
  const result = partitionAttachments([]);
  assert.equal(result.rejectedAll, true);
  assert.deepEqual(result.uploads, []);
  const nameless = partitionAttachments([file("  ")]);
  assert.deepEqual(nameless.rejected, [{ name: "  ", reason: "emptyName" }]);
});

test("references inside the cwd become relative, temp uploads stay absolute", () => {
  assert.deepEqual(attachmentReference("/repo/docs/plan.md", "/repo"), {
    value: "docs/plan.md", absolutePath: "/repo/docs/plan.md", outsideCwd: false,
  });
  // A sibling whose name merely starts with the cwd must not be treated as inside it.
  assert.equal(attachmentReference("/repo-other/x.md", "/repo").value, "/repo-other/x.md");
  assert.equal(attachmentReference("/repo-other/x.md", "/repo").outsideCwd, true);
  assert.equal(attachmentReference("/tmp/pi-web-uploads/a/report.csv", "/repo").outsideCwd, true);
  // Windows paths are compared with separators, not raw prefixes.
  assert.equal(attachmentReference("C:\\repo\\a b.md", "C:\\repo").value, "a b.md");
  assert.equal(attachmentReference("/repo/", "/repo/").value, ".");
});

test("undo strips exactly the inserted tokens", () => {
  const text = "look at @docs/plan.md and @tmp/report.csv please";
  assert.equal(stripAttachmentReferences(text, ["docs/plan.md", "tmp/report.csv"]), "look at and please");
  const quoted = 'check @"my notes.md" now';
  assert.equal(stripAttachmentReferences(quoted, ["my notes.md"]), "check now");
  // Untouched text is returned as-is.
  assert.equal(stripAttachmentReferences("nothing here", ["docs/plan.md"]), "nothing here");
});

test("chips become @ tokens only when the message is sent", () => {
  const file = (path, reference, name = reference) => ({
    id: `${path}:${name}`, name, directory: "/d", path, reference,
  });
  const files = [file("/repo/a.txt", "a.txt"), file("/tmp/b file.txt", "/tmp/b file.txt")];
  assert.equal(withAttachmentReferences("hello", files), 'hello @a.txt @"/tmp/b file.txt"');
  // A file the user already mentioned is not appended twice.
  assert.equal(withAttachmentReferences("look at @a.txt", files), 'look at @a.txt @"/tmp/b file.txt"');
  // No text at all: just the tokens.
  assert.equal(withAttachmentReferences("   ", [files[0]]), "@a.txt");
  assert.equal(withAttachmentReferences("plain", []), "plain");
});

test("duplicate chip identities are rejected by path", () => {
  const file = { id: "x", name: "a.md", directory: "/d", path: "/d/a.md", reference: "a.md" };
  assert.equal(canAddAttachmentFile([file], "/d/a.md"), false);
  assert.equal(canAddAttachmentFile([file], "/d/other.md"), true);
});
