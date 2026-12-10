import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup, renderToPipeableStream } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { PlantumlBlock } = await jiti.import("./PlantumlBlock.tsx");
const { MarkdownBody } = await jiti.import("./MarkdownBody.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");
const code = "@startuml\nAlice -> Bob: 你好😀\n@enduml";

function withI18n(element) {
  return React.createElement(I18nProvider, null, element);
}

function renderBlock(props) {
  return renderToStaticMarkup(withI18n(React.createElement(PlantumlBlock, props)));
}

function assertNoRemoteMarkup(html) {
  assert.doesNotMatch(html, /<img\b|<link\b|\bsrc=|\/svg\/~h/);
}

test("idle block shows escaped source, privacy note, Render and Copy, without an image or preload", () => {
  const html = renderBlock({ code });
  assert.match(html, /<pre[^>]*><code[^>]*>@startuml\nAlice -&gt; Bob: 你好😀\n@enduml<\/code><\/pre>/);
  assert.match(html, /Rendering sends the diagram source to plantuml\.com\./);
  assert.match(html, />Render diagram<\/button>/);
  assert.match(html, />Copy<\/button>/);
  assert.doesNotMatch(html, /disabled/);
  assertNoRemoteMarkup(html);
});

test("streaming block shows source and disables Render without any remote markup", () => {
  const html = renderBlock({ code, isStreaming: true });
  assert.match(html, /<button[^>]*disabled=""[^>]*>Render diagram<\/button>/);
  assert.match(html, /Alice/);
  assertNoRemoteMarkup(html);
});

test("empty source stays local and cannot be rendered", () => {
  const html = renderBlock({ code: " \n\t" });
  assert.match(html, /<button[^>]*disabled=""[^>]*>Render diagram<\/button>/);
  assertNoRemoteMarkup(html);
});

function renderResolved(element) {
  return new Promise((resolve, reject) => {
    const output = new PassThrough();
    const chunks = [];
    output.on("data", (chunk) => chunks.push(chunk));
    output.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    output.on("error", reject);
    const stream = renderToPipeableStream(element, {
      onAllReady() { stream.pipe(output); },
      onError: reject,
    });
  });
}

test("markdown resolves both PlantUML fence aliases lazily without requesting diagrams", async () => {
  for (const lang of ["plantuml", "puml", "PlantUML", "PUML"]) {
    for (const isStreaming of [false, true]) {
      const html = await renderResolved(withI18n(React.createElement(
        MarkdownBody,
        { isStreaming },
        `\`\`\`${lang}\n${code}\n\`\`\``,
      )));
      assert.match(html, />Render diagram<\/button>/, lang);
      assert.match(html, /Rendering sends the diagram source to plantuml\.com\./);
      assertNoRemoteMarkup(html);
    }
  }
});

test("markdown retains a lazy PlantumlBlock import and plain-source Suspense fallback", async () => {
  const source = await readFile(new URL("./MarkdownBody.tsx", import.meta.url), "utf8");
  assert.match(source, /const PlantumlBlock = lazy\(\(\) => import\("\.\/PlantumlBlock"\)/);
  assert.doesNotMatch(source, /import .* from ["']\.\/PlantumlBlock["']/);
  assert.match(source, /if \(isPlantumlLang\(lang\)\) \{\s*return \(\s*<Suspense fallback=\{<pre><code>/);
});
