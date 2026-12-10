import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { ProjectGroupTabs } = await jiti.import("./ProjectGroupTabs.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");
const noop = () => {};
const props = { groups: [{ id: "g", name: "Group" }], counts: { all: 3, g: 0 }, activeGroupId: null, onSelect: noop, onCreate: noop, onRename: noop, onDelete: noop, onMove: noop };
const render = (overrides = {}) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ProjectGroupTabs, { ...props, ...overrides })));

test("All is first and selected only for null active id", () => {
  const all = render();
  assert.match(all, /role="tab" aria-selected="true"[^>]*><span>All<\/span>/);
  assert.ok(all.indexOf("<span>All</span>") < all.indexOf("<span>Group</span>"));
  const group = render({ activeGroupId: "g" });
  assert.match(group, /role="tab" aria-selected="false"[^>]*><span>All<\/span>/);
  assert.match(group, /role="tab" aria-selected="true"[^>]*><span>Group<\/span>/);
});
test("counts include zero and status dots have accessible labels", () => {
  const html = render({ runningGroupIds: new Set(["g"]), unreadGroupIds: new Set(["g"]) });
  assert.match(html, /codex-group-tab-count">3</);
  assert.match(html, /codex-group-tab-count">0</);
  assert.match(html, /aria-label="Group has a running session"/);
  assert.match(html, /aria-label="Group has an unread session"/);
});
test("add is disabled at the limit", () => {
  assert.match(render({ maxGroups: 1 }), /class="codex-group-tab-add"[^>]*disabled=""/);
});
test("translations, styles, and dialog implementation are present", async () => {
  const keys = ["groupAll", "groupNew", "groupRename", "groupDelete", "groupDeleteConfirm", "groupNamePlaceholder", "groupLimit", "groupMenu", "groupMoveLeft", "groupMoveRight", "groupRunning", "groupUnread", "groupAssigned", "groupUngrouped", "groupLoadFailed", "groupSaveFailed", "groupChangedElsewhere"];
  for (const locale of ["en", "zh-CN"]) {
    const source = await readFile(new URL(`../lib/i18n/messages/${locale}.ts`, import.meta.url), "utf8");
    for (const key of keys) assert.ok(source.includes(`"sidebar.${key}"`), `${locale}: ${key}`);
  }
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  for (const name of ["codex-group-tabs", "codex-group-tab", "codex-group-tab-count", "codex-group-tab-dot", "codex-group-tab-add", "codex-group-tab-menu", "codex-group-tab-rename", "codex-group-error"]) assert.ok(css.includes(`.${name}`));
  assert.ok(css.includes('.codex-group-tab[data-active="true"]'));
  const source = await readFile(new URL("./ProjectGroupTabs.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /window\.confirm/);
});

test("the inline name editor respects the shared limit and the menu takes focus", async () => {
  const source = await readFile(new URL("./ProjectGroupTabs.tsx", import.meta.url), "utf8");
  assert.match(source, /maxLength=\{MAX_GROUP_NAME_LENGTH\}/);
  assert.match(source, /requestAnimationFrame\(\(\) => \{\s*menuRef\.current\?\.querySelector/);
  assert.match(source, /\["ArrowDown", "ArrowUp", "Home", "End"\]/);
});
