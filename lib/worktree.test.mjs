import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./worktree.ts");
}

async function git(cwd, args) {
  await execFileAsync("git", ["-C", cwd, ...args]);
}

test("main and linked worktrees share one canonical project root", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  const linked = path.join(tempRoot, "linked");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await git(repo, ["worktree", "add", "-b", "feature/test", linked]);

  const { findCurrentWorktreePath, listWorktrees, resolveProject } = await loadSubject();
  const mainProject = await resolveProject(`${repo}${path.sep}`);
  const linkedProject = await resolveProject(linked);

  assert.equal(mainProject.isTopLevel, true);
  assert.equal(mainProject.isWorktree, false);
  assert.equal(linkedProject.isTopLevel, true);
  assert.equal(linkedProject.isWorktree, true);
  assert.equal(linkedProject.branch, "feature/test");
  assert.equal(mainProject.projectRoot, linkedProject.projectRoot);

  const worktrees = await listWorktrees(linked);
  const listedLinked = worktrees.find((worktree) => worktree.branch === "feature/test");
  assert.ok(listedLinked);
  assert.equal(findCurrentWorktreePath(worktrees, `${linked}${path.sep}`), listedLinked.path);
});

test("resolves directories outside a repository without forking git", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-nogit-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const { resolveProject } = await loadSubject();
  globalThis.__piProjectCache = undefined;
  globalThis.__piProjectPending = undefined;
  globalThis.__piGitSlots = undefined;

  const dirs = [];
  for (let index = 0; index < 40; index += 1) {
    const dir = path.join(tempRoot, `dir-${index}`);
    await mkdir(dir, { recursive: true });
    dirs.push(dir);
  }

  const resolved = await Promise.all(dirs.map((dir) => resolveProject(dir)));
  for (const info of resolved) {
    assert.equal(info.isTopLevel, false);
    assert.equal(info.isWorktree, false);
  }
  // A missing `.git` above the cwd is decided from the filesystem: no process.
  assert.equal(globalThis.__piGitSlots?.peak ?? 0, 0);
});

test("throttles the git fan-out while still resolving in parallel", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-throttle-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repos = [];
  for (let index = 0; index < 20; index += 1) {
    const repo = path.join(tempRoot, `repo-${index}`);
    await execFileAsync("git", ["init", repo]);
    // An unborn HEAD makes the combined rev-parse fail, so commit once.
    await execFileAsync("git", [
      "-C", repo,
      "-c", "user.name=Pi Web Test",
      "-c", "user.email=pi-web-test@example.invalid",
      "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "-m", "init",
    ]);
    repos.push(repo);
  }

  const { resolveProject } = await loadSubject();
  globalThis.__piProjectCache = undefined;
  globalThis.__piProjectPending = undefined;
  globalThis.__piGitSlots = undefined;

  const resolved = await Promise.all(repos.map((repo) => resolveProject(repo)));
  for (const info of resolved) {
    assert.equal(info.isTopLevel, true);
    assert.equal(info.isWorktree, false);
  }

  const peak = globalThis.__piGitSlots?.peak ?? 0;
  assert.ok(peak <= 16, `git fan-out peaked at ${peak}, expected at most 16`);
  assert.ok(peak > 1, `git fan-out never overlapped (peak ${peak})`);
  // Every in-flight entry is released, so a later refresh is not deduped onto
  // a settled promise.
  assert.equal(globalThis.__piProjectPending?.size ?? 0, 0);
});

test("caches a missing cwd for far longer than a live one", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-missing-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const { resolveProject } = await loadSubject();
  globalThis.__piProjectCache = undefined;
  globalThis.__piProjectPending = undefined;

  const missing = path.join(tempRoot, "gone");
  const info = await resolveProject(missing);
  assert.equal(info.projectRoot, missing);

  const cached = globalThis.__piProjectCache?.get(missing);
  assert.ok(cached);
  assert.ok(cached.expiresAt - Date.now() > 5 * 60_000, "missing cwd should cache for minutes");
});

test("shares one in-flight resolution per cwd", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-dedupe-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  await execFileAsync("git", ["init", repo]);
  const { resolveProject } = await loadSubject();
  globalThis.__piProjectCache = undefined;
  globalThis.__piProjectPending = undefined;

  const [first, second] = await Promise.all([resolveProject(repo), resolveProject(repo)]);
  assert.equal(first, second);
  assert.equal(globalThis.__piProjectPending?.size ?? 0, 0);
  assert.ok(globalThis.__piProjectCache?.has(repo));
});

test("a repo subdirectory keeps its own project identity without a git call", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-subdir-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  const subdir = path.join(repo, "packages", "app");
  await execFileAsync("git", ["init", repo]);
  await execFileAsync("git", [
    "-C", repo,
    "-c", "user.name=Pi Web Test",
    "-c", "user.email=pi-web-test@example.invalid",
    "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-m", "init",
  ]);
  await mkdir(subdir, { recursive: true });

  const { resolveProject } = await loadSubject();
  globalThis.__piProjectCache = undefined;
  globalThis.__piProjectPending = undefined;
  globalThis.__piGitSlots = undefined;

  const info = await resolveProject(subdir);
  // Subdirectories are intentionally their own project: creating a session here
  // must keep the session's cwd, not the repo root (see resolveProject).
  assert.equal(info.projectRoot, subdir);
  assert.equal(info.isTopLevel, false);
  assert.equal(info.isWorktree, false);
  assert.equal(info.branch, null);
  assert.equal(globalThis.__piGitSlots?.peak ?? 0, 0);

  // The top level above it is still resolved through git.
  const top = await resolveProject(repo);
  assert.equal(top.isTopLevel, true);
  assert.equal(top.projectRoot, top.projectRoot);
  assert.equal(globalThis.__piGitSlots?.peak ?? 0, 1);
});
