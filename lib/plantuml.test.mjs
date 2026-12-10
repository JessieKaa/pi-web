import assert from "node:assert/strict";
import test from "node:test";
import { isPlantumlLang, plantumlSvgUrl, PLANTUML_SERVER } from "./plantuml.ts";

const prefix = "https://www.plantuml.com/plantuml/svg/~h";

test("recognizes only plantuml and puml, case-insensitively", () => {
  for (const lang of ["plantuml", "puml", "PlantUML", "PUML", "pUmL"]) {
    assert.equal(isPlantumlLang(lang), true, lang);
  }
  for (const lang of ["", "uml", "mermaid", "plantuml-extra", " plantuml", "puml\n"]) {
    assert.equal(isPlantumlLang(lang), false, JSON.stringify(lang));
  }
});

test("uses the default server and PlantUML lowercase ~h text encoding for ASCII", () => {
  assert.equal(PLANTUML_SERVER, "https://www.plantuml.com/plantuml");
  assert.equal(plantumlSvgUrl("Alice -> Bob: Hi"), `${prefix}416c696365202d3e20426f623a204869`);
});

test("encodes Chinese characters and emoji as UTF-8 multi-byte sequences", () => {
  assert.equal(plantumlSvgUrl("你好😀"), `${prefix}e4bda0e5a5bdf09f9880`);
});

test("trims only trailing LF or CRLF newlines", () => {
  assert.equal(plantumlSvgUrl(" A \n\n"), `${prefix}204120`);
  assert.equal(plantumlSvgUrl(" A \r\n\r\n"), `${prefix}204120`);
  assert.equal(plantumlSvgUrl("A\n \t"), `${prefix}410a2009`);
});

test("preserves leading and inner newlines, whitespace, and source text", () => {
  const source = "\n@startuml\r\n Alice -> Bob: Hi \n@enduml\n";
  assert.equal(plantumlSvgUrl(source), prefix + Buffer.from(source.slice(0, -1), "utf8").toString("hex"));
  assert.equal(plantumlSvgUrl("Alice"), `${prefix}416c696365`);
});

test("supports an explicit server without rewriting it", () => {
  assert.equal(plantumlSvgUrl("A", "http://localhost:8080/plantuml"), "http://localhost:8080/plantuml/svg/~h41");
});

test("rejects empty and whitespace-only sources", () => {
  for (const source of ["", " ", "\n\r\n", " \t\r\n ", "\u3000"]) {
    assert.throws(() => plantumlSvgUrl(source), /source must not be empty/);
  }
});
