import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const require = createRequire(import.meta.url);

// A tiny, ordinary OOXML package. STORE keeps the fixture's size representative
// of its XML content and avoids relying on high compression ratios.
async function createDocx() {
  const mammothRequire = createRequire(require.resolve("mammoth"));
  const JSZip = mammothRequire("jszip");
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p>
    <w:r><w:t xml:space="preserve">Quarterly &amp; &lt;report&gt; </w:t></w:r>
    <w:r><w:rPr><w:b/></w:rPr><w:t>Résumé 安全</w:t></w:r>
  </w:p></w:body>
</w:document>`);
  return zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
}

test("DOCX preview converts real OOXML through Mammoth's patched xmldom parser", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-docx-preview-"));
  const env = new Map(["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR"].map((key) => [key, process.env[key]]));
  const globals = new Map(
    ["__piAllowedRootsCache", "__piAdditionalAllowedRoots"].map((key) => [key, globalThis[key]]),
  );
  t.after(() => {
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const [key, value] of globals) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  process.env.HOME = process.env.USERPROFILE = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  mkdirSync(process.env.HOME);
  mkdirSync(process.env.PI_CODING_AGENT_DIR);
  delete globalThis.__piAllowedRootsCache;
  globalThis.__piAdditionalAllowedRoots = new Set();

  // Resolve from Mammoth's actual XML adapter so a vulnerable nested copy fails
  // even when a patched package is also present at the application root.
  const xmlRequire = createRequire(require.resolve("mammoth/lib/xml/xmldom.js"));
  const { version } = xmlRequire("@xmldom/xmldom/package.json");
  const [major, minor, patch] = version.split(".").map(Number);
  assert.ok(
    major === 0 && minor === 8 && patch >= 15,
    `Mammoth resolves xmldom ${version}; expected >=0.8.15 <0.9`,
  );
  const { DOMParser } = xmlRequire("@xmldom/xmldom");
  const parseFromString = DOMParser.prototype.parseFromString;
  const parsedXml = [];
  t.mock.method(DOMParser.prototype, "parseFromString", function (source, mimeType) {
    parsedXml.push(source);
    return parseFromString.call(this, source, mimeType);
  });

  const bytes = await createDocx();
  assert.ok(bytes.length < 4096, "the fixture stays small and bounded");
  const filePath = join(root, "review & notes.docx");
  writeFileSync(filePath, bytes);

  const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });
  const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
  const { GET } = await jiti.import("./[...path]/route.ts");
  allowFileRoot(root);
  const segments = filePath.replace(/\\/g, "/").split("/").filter(Boolean);
  const response = await GET(
    new Request(`http://localhost/api/files/${segments.map(encodeURIComponent).join("/")}?type=preview`),
    { params: Promise.resolve({ path: segments }) },
  );
  const html = await response.text();
  assert.equal(response.status, 200, html);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(html, /<p>Quarterly &amp; &lt;report&gt; <strong>Résumé 安全<\/strong><\/p>/);
  assert.match(html, /<div class="file-title">review &amp; notes\.docx<\/div>/);
  assert.ok(parsedXml.some((xml) => xml.includes("<w:document") && xml.includes("Résumé 安全")),
    "the real patched DOMParser parsed the document used by the preview route");
});
