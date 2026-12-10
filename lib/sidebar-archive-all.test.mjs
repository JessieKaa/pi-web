import assert from "node:assert/strict";
import test from "node:test";
import { sessionIdsToArchive } from "./sidebar-archive-all.ts";

const projectPath = "/work/repo";
const primary = (id, extra = {}) => ({ id, cwd: projectPath, ...extra });

test("archive all selects primary sessions only, including legacy sessions without a role", () => {
  const sessions = [
    primary("legacy"),
    primary("parent", { sessionRole: "primary" }),
    primary("child", { sessionRole: "subagent", rootSessionId: "parent" }),
    primary("orphan", { sessionRole: "subagent" }),
  ];
  assert.deepEqual(sessionIdsToArchive(sessions, projectPath, new Set()), ["legacy", "parent"]);
});

test("archive all respects already-archived ids and does not mutate inputs", () => {
  const sessions = Object.freeze([primary("archived"), primary("visible")]);
  const archivedIds = new Set(["archived", "other-project"]);
  assert.deepEqual(sessionIdsToArchive(sessions, projectPath, archivedIds), ["visible"]);
  assert.deepEqual([...archivedIds], ["archived", "other-project"]);
  assert.equal(sessions.length, 2);
  assert.deepEqual(sessionIdsToArchive(sessions, projectPath, new Set(["archived", "visible"])), []);
});

test("archive all returns an empty selection for empty sessions", () => {
  assert.deepEqual(sessionIdsToArchive([], projectPath, new Set()), []);
});

test("archive all excludes different projects, including nested paths", () => {
  const sessions = [primary("same"), primary("different", { cwd: "/work/other" }), primary("nested", { cwd: `${projectPath}/nested` })];
  assert.deepEqual(sessionIdsToArchive(sessions, projectPath, new Set()), ["same"]);
});

test("archive all uses projectRoot before cwd, matching worktree grouping", () => {
  const sessions = [
    primary("worktree", { cwd: "/work/repo-worktrees/feature", projectRoot: projectPath }),
    primary("other-root", { projectRoot: "/work/other" }),
    primary("fallback"),
  ];
  assert.deepEqual(sessionIdsToArchive(sessions, projectPath, new Set()), ["worktree", "fallback"]);
});

test("archive all deduplicates primary ids like the sidebar visible-session list", () => {
  assert.deepEqual(sessionIdsToArchive([primary("one"), primary("one")], projectPath, new Set()), ["one"]);
});
