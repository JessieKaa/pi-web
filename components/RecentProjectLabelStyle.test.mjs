import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
const rule = (selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `missing rule: ${selector}`);
  return match[1];
};

test("Recent project headings retain full size and offer compact styling", () => {
  assert.match(rule(".codex-recent-project-heading"), /min-height:\s*28px\s*;/);
  const compact = rule('.codex-recent-project-heading[data-compact="true"]');
  assert.match(compact, /(?:^|;)\s*height:\s*18px\s*;/);
  assert.match(compact, /min-height:\s*18px\s*;/);
  assert.match(rule('.codex-recent-project-heading[data-compact="true"] svg'), /width:\s*12px\s*;\s*height:\s*12px/);
  assert.match(rule(".codex-recent-project-name"), /text-overflow:\s*ellipsis/);
  assert.match(rule(".codex-recent-project-group .codex-recent-session-row"), /margin-left:\s*8px/);
});

test("sessions under a project heading are indented and connected by a guide", () => {
  assert.match(rule(".codex-recent-project-group .codex-recent-session-row"), /margin-left:\s*8px/);
  assert.match(rule('.codex-recent-project-group[data-heading="true"] .codex-recent-session-row'), /margin-left:\s*16px/);
  const guide = rule('.codex-recent-project-group[data-heading="true"]::before');
  assert.match(guide, /position:\s*absolute/);
  assert.match(guide, /width:\s*1px/);
  assert.match(guide, /background:\s*var\(--border\)/);
  // The guide starts below the heading; the compact heading is 10px shorter.
  assert.match(rule('.codex-recent-project-group[data-heading="true"][data-compact="true"]::before'), /top:\s*19px/);
});

test("Recent prefix truncates and keeps its separator", () => {
  const prefix = rule(".codex-recent-project-prefix");
  assert.match(prefix, /max-width:\s*56px\s*;/);
  assert.match(prefix, /text-overflow:\s*ellipsis\s*;/);
  assert.match(rule(".codex-recent-project-prefix::after"), /content:\s*["']·["']/);
});

test("Recent header label and button flex rules are scoped", () => {
  const label = rule(".codex-recent-section-header > .codex-sidebar-section-heading > span");
  // The label itself truncates; the width lives on its flexed button.
  for (const declaration of [/min-width:\s*0\s*;/, /overflow:\s*hidden\s*;/, /text-overflow:\s*ellipsis\s*;/, /white-space:\s*nowrap\s*;/]) assert.match(label, declaration);
  assert.match(rule(".codex-recent-section-header > .codex-sidebar-section-heading"), /flex:\s*1 1 0/);
  assert.match(rule(".codex-recent-section-header > .codex-sidebar-icon-button"), /flex:\s*0 0 auto/);
});

test("new Recent rules do not hardcode hex colors", () => {
  for (const selector of [
    ".codex-recent-section-header > .codex-sidebar-section-heading > span",
    ".codex-recent-section-header > .codex-sidebar-icon-button",
    '.codex-recent-project-heading[data-compact="true"]',
    '.codex-recent-project-heading[data-compact="true"] svg',
    ".codex-recent-project-prefix",
    ".codex-recent-project-prefix::after",
  ]) assert.doesNotMatch(rule(selector), /#[0-9a-f]{3,8}\b/i, selector);
});

test("Recent label mode translations exist exactly once in both locales", () => {
  for (const locale of ["en", "zh-CN"]) {
    const source = readFileSync(new URL(`../lib/i18n/messages/${locale}.ts`, import.meta.url), "utf8");
    for (const suffix of ["", "Full", "Short", "Hidden"]) {
      const key = `sidebar.recentLabelMode${suffix}`;
      assert.equal(source.split(`"${key}":`).length - 1, 1, `${locale}: ${key}`);
    }
  }
});
