import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./ExtensionPermissionBar.tsx", import.meta.url), "utf8");

test("permission bar stays inside the active chat column", () => {
  assert.doesNotMatch(source, /createPortal/);
  assert.doesNotMatch(source, /showModal/);
  assert.match(source, /role="alertdialog"/);
  assert.match(source, /aria-modal="false"/);
  assert.match(source, /className="codex-inline-permission"/);
});

test("permission bar handles queue-facing response shapes", () => {
  assert.match(source, /\{ cancelled: true \}/);
  assert.match(source, /\{ value: string \}/);
  assert.match(source, /\{ confirmed: boolean \}/);
  assert.match(source, /request\.expiresAt/);
  assert.match(source, /\^\[1-9\]\$/);
  assert.match(source, /ArrowDown/);
});
