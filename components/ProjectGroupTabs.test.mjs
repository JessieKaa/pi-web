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
  assert.match(all, /role="tab" aria-selected="true"[^>]*><span class="codex-group-tab-label">All<\/span>/);
  assert.ok(all.indexOf('>All</span>') < all.indexOf('>Group</span>'));
  const group = render({ activeGroupId: "g" });
  assert.match(group, /role="tab" aria-selected="false"[^>]*><span class="codex-group-tab-label">All<\/span>/);
  assert.match(group, /role="tab" aria-selected="true"[^>]*><span class="codex-group-tab-label">Group<\/span>/);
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

test("the active tab is scrolled back into view and the add control stays reachable", async () => {
  const source = await readFile(new URL("./ProjectGroupTabs.tsx", import.meta.url), "utf8");
  // Creating a group focused the rename input at the far end and the strip
  // stayed scrolled past 全部, hiding the first tab.
  assert.match(source, /bar\.scrollLeft = 0;/);
  assert.match(source, /bar\.scrollLeft = Math\.max\(0, left - 8\)/);
  // ＋ lives outside the scrolling list, so it never scrolls out of reach.
  const row = source.slice(source.indexOf('className="codex-group-tabs-row"'), source.indexOf("{menu && selectedMenuGroup"));
  const list = row.slice(row.indexOf('className="codex-group-tabs"'), row.indexOf("</div>"));
  assert.doesNotMatch(list, /codex-group-tab-add/);
  assert.match(row, /codex-group-tab-add/);
});

test("the tab bar uses flat tabs, an ellipsized label, and a touch fallback for the menu", async () => {
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  const bar = css.slice(css.indexOf(".codex-group-tabs-row"), css.indexOf(".codex-group-error"));
  // The old edge mask clipped the first tab's glyphs.
  assert.doesNotMatch(bar, /mask-image/);
  assert.match(bar, /\.codex-group-tab-label \{[^}]*text-overflow: ellipsis/);
  assert.match(bar, /@media \(hover: none\) \{ \.codex-group-tab-menu \{ opacity: 1; \} \}/);
});

test("overflowing groups are scrollable and say so without hiding the strip", async () => {
  const source = await readFile(new URL("./ProjectGroupTabs.tsx", import.meta.url), "utf8");
  assert.match(source, /className="codex-group-tabs-scroll" data-direction="right"/);
  assert.match(source, /data-fade=\{scrollState\.right \? "right"/);
  assert.match(source, /bar\.scrollBy\(\{ left: direction/);
  // Arrows live outside the strip: inside, they stole width from the chips.
  const wrap = source.slice(source.indexOf('className="codex-group-tabs-wrap"'), source.indexOf("{editing === \"\" ?"));
  const strip = wrap.slice(wrap.indexOf('className="codex-group-tabs"'), wrap.indexOf("})}"));
  assert.doesNotMatch(strip, /codex-group-tabs-scroll/);
});

test("a vertical wheel over the group row walks the strip sideways", async () => {
  const source = await readFile(new URL("./ProjectGroupTabs.tsx", import.meta.url), "utf8");
  // Bound to the whole row (gaps, arrows, ＋) and to the strip's own scroller.
  assert.match(source, /row\.addEventListener\("wheel", onWheel, \{ passive: false \}\)/);
  assert.match(source, /row\.removeEventListener\("wheel", onWheel\)/);
  assert.match(source, /Math\.abs\(event\.deltaX\) > Math\.abs\(event\.deltaY\) \? event\.deltaX : event\.deltaY/);
  // Pinch-zoom stays the browser's, and an exhausted strip releases the gesture.
  assert.match(source, /if \(event\.ctrlKey\) return;/);
  assert.match(source, /if \(next === bar\.scrollLeft\) return;/);
  assert.match(source, /event\.preventDefault\(\);\n\s*bar\.scrollLeft = next;/);
});
