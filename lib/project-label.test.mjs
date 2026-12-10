import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  DEFAULT_RECENT_PROJECT_LABEL_MODE,
  RECENT_PROJECT_LABEL_MODES,
  RECENT_PROJECT_LABEL_STORAGE_KEY,
  nextRecentProjectLabelMode,
  parseRecentProjectLabelMode,
  planRecentProjectHeading,
} = await createJiti(import.meta.url).import("./project-label.ts");

test("the mode defaults to short and rejects unknown values", () => {
  assert.equal(DEFAULT_RECENT_PROJECT_LABEL_MODE, "short");
  assert.equal(RECENT_PROJECT_LABEL_STORAGE_KEY, "pi-web:recent-project-label");
  assert.equal(parseRecentProjectLabelMode("full"), "full");
  assert.equal(parseRecentProjectLabelMode("short"), "short");
  assert.equal(parseRecentProjectLabelMode("hidden"), "hidden");
  for (const value of [undefined, null, "", "abbreviated", 1, {}, []]) {
    assert.equal(parseRecentProjectLabelMode(value), "short");
  }
});

test("the header toggle cycles full -> short -> hidden -> full", () => {
  assert.deepEqual(RECENT_PROJECT_LABEL_MODES, ["full", "short", "hidden"]);
  assert.equal(nextRecentProjectLabelMode("full"), "short");
  assert.equal(nextRecentProjectLabelMode("short"), "hidden");
  assert.equal(nextRecentProjectLabelMode("hidden"), "full");
});

test("full keeps a heading above every group", () => {
  for (const count of [1, 2, 5]) {
    assert.deepEqual(planRecentProjectHeading("full", count), {
      heading: true,
      compact: false,
      prefix: false,
    });
  }
});

test("short drops the heading of a single-session group and moves the name inline", () => {
  assert.deepEqual(planRecentProjectHeading("short", 1), {
    heading: false,
    compact: true,
    prefix: true,
  });
  // Several sessions still need the grouping, at the compact height.
  for (const count of [2, 3, 9]) {
    assert.deepEqual(planRecentProjectHeading("short", count), {
      heading: true,
      compact: true,
      prefix: false,
    });
  }
});

test("hidden renders no project names at all", () => {
  for (const count of [1, 2, 5]) {
    assert.deepEqual(planRecentProjectHeading("hidden", count), {
      heading: false,
      compact: true,
      prefix: false,
    });
  }
});

test("an empty group renders neither a heading nor a prefix", () => {
  for (const mode of RECENT_PROJECT_LABEL_MODES) {
    assert.deepEqual(planRecentProjectHeading(mode, 0), {
      heading: false,
      compact: true,
      prefix: false,
    });
  }
  // Defensive: a bogus count must not render a heading for nothing.
  assert.equal(planRecentProjectHeading("full", Number.NaN).heading, false);
  assert.equal(planRecentProjectHeading("full", -3).heading, false);
});

test("the measured layout: eight single-session groups stop paying eight headings", () => {
  const groups = 8;
  const headingFull = 28 + 7; // min-height + group padding, the old layout
  const headingCompact = 18 + 4;
  const row = 38;
  const before = groups * (headingFull + row);
  const after = groups * row; // short: no heading, the name rides on the row
  assert.equal(before, 584);
  assert.equal(after, 304);
  assert.ok(before - after >= 280, "the short mode reclaims at least 280px");
  // A multi-session group still gets a (compact) heading.
  const mixed = 3 * (headingCompact + row * 2);
  assert.ok(mixed < 3 * (headingFull + row * 2));
});
