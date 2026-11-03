import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { discloseProjectSessions, PROJECT_SESSION_INITIAL_LIMIT, PROJECT_SESSION_INCREMENT } = await jiti.import("./project-session-disclosure.ts");
const { filterProjectSessions } = await jiti.import("./codex-sidebar-search.ts");
const sessions = Array.from({ length: 55 }, (_, i) => ({ id: String(i), firstMessage: i % 2 ? "needle" : "other" }));
const disclose = (list, limit, selected = null, active = new Set(), unread = new Set()) => discloseProjectSessions(list, limit, selected, active, unread);

test("starts at ten, grows by twenty, and resets", () => {
  assert.equal(disclose(sessions, PROJECT_SESSION_INITIAL_LIMIT).remaining, 45);
  assert.equal(disclose(sessions, PROJECT_SESSION_INITIAL_LIMIT + PROJECT_SESSION_INCREMENT).visible.length, 30);
  assert.equal(disclose(sessions, 50).remaining, 5);
  assert.equal(disclose(sessions, PROJECT_SESSION_INITIAL_LIMIT).visible.length, 10);
});

test("important sessions are additional, deduplicated, and remain in recency order", () => {
  const result = disclose(sessions, 10, "30", new Set(["2", "30", "40"]), new Set(["40", "50", "missing"]));
  assert.deepEqual(result.visible.map((s) => s.id), [...sessions.slice(0, 10).map((s) => s.id), "30", "40", "50"]);
  assert.equal(result.remaining, 42);
});

test("show more reveals twenty hidden rows even when the next twenty are important", () => {
  const active = new Set(sessions.slice(10, 30).map((session) => session.id));
  const initial = disclose(sessions, 10, null, active);
  const expanded = disclose(sessions, 30, null, active);
  assert.equal(initial.visible.length, 30);
  assert.equal(initial.remaining, 25);
  assert.deepEqual(expanded.visible.map((session) => session.id), sessions.slice(0, 50).map((session) => session.id));
  assert.equal(expanded.remaining, 5);
});

test("mixed important rows do not consume the additional allowance", () => {
  const important = new Set(["12", "15", "29", "35", "54"]);
  const expanded = disclose(sessions, 30, "15", important, new Set(["29", "40"]));
  assert.deepEqual(expanded.visible.map((session) => session.id), [...sessions.slice(0, 33).map((s) => s.id), "35", "40", "54"]);
  assert.equal(expanded.remaining, 19);
});

test("search filters the whole project before limiting, without leaking important nonmatches", () => {
  const project = { path: "/project", sessions };
  const matches = filterProjectSessions(project, "needle");
  assert.equal(matches.length, 27);
  const result = disclose(matches, 10, "20", new Set(["51"]));
  assert.equal(result.visible.length, 11);
  assert.equal(result.remaining, 16);
  assert.equal(result.visible.at(-1).id, "51");
  assert.equal(filterProjectSessions(project, "absent"), null);
});

test("limits are independent when applied to different projects", () => {
  const first = disclose(sessions, 30);
  const second = disclose(sessions.slice(0, 25), 10);
  assert.equal(first.remaining, 25);
  assert.equal(second.remaining, 15);
});
