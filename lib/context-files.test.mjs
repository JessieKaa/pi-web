import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const { preferAgentsMdContextFiles, findPreferredContextFile } = await import("./context-files.ts");

function createTempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-context-files-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(dir, name, content) {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content);
  return filePath;
}

test("replaces AGENTS.override.md with the same-directory AGENTS.md", (t) => {
  const root = createTempRoot(t);
  const override = write(root, "AGENTS.override.md", "override");
  const agents = write(root, "AGENTS.md", "agents");

  const result = preferAgentsMdContextFiles({ agentsFiles: [{ path: override, content: "override" }] });

  assert.deepEqual(result.agentsFiles, [{ path: agents, content: "agents" }]);
});

test("keeps ordering and untouched files when no override is present", (t) => {
  const root = createTempRoot(t);
  const globalFile = write(path.join(root, "agent"), "AGENTS.md", "global");
  const projectFile = write(path.join(root, "project"), "CLAUDE.md", "project");
  const base = {
    agentsFiles: [
      { path: globalFile, content: "global" },
      { path: projectFile, content: "project" },
    ],
  };

  assert.deepEqual(preferAgentsMdContextFiles(base), base);
});

test("drops a directory whose only context file is AGENTS.override.md", (t) => {
  const root = createTempRoot(t);
  const parent = write(root, "AGENTS.md", "parent");
  const override = write(path.join(root, "nested"), "AGENTS.override.md", "override");

  const result = preferAgentsMdContextFiles({
    agentsFiles: [
      { path: parent, content: "parent" },
      { path: override, content: "override" },
    ],
  });

  assert.deepEqual(result.agentsFiles, [{ path: parent, content: "parent" }]);
});

test("falls back through the SDK's remaining candidate names", (t) => {
  const root = createTempRoot(t);
  const override = write(root, "AGENTS.override.md", "override");
  const claude = write(root, "CLAUDE.md", "claude");

  const result = preferAgentsMdContextFiles({ agentsFiles: [{ path: override, content: "override" }] });

  assert.deepEqual(result.agentsFiles, [{ path: claude, content: "claude" }]);
});

test("prefers AGENTS.md over CLAUDE.md in the replacement directory", (t) => {
  const root = createTempRoot(t);
  write(root, "AGENTS.override.md", "override");
  write(root, "CLAUDE.md", "claude");
  const agents = write(root, "AGENTS.md", "agents");

  assert.equal(findPreferredContextFile(root), agents);
});

test("strips a BOM from the replacement content", (t) => {
  const root = createTempRoot(t);
  const override = write(root, "AGENTS.override.md", "override");
  write(root, "AGENTS.md", "\ufeffagents");

  const result = preferAgentsMdContextFiles({ agentsFiles: [{ path: override, content: "override" }] });

  assert.equal(result.agentsFiles[0].content, "agents");
});

test("a directory entry that is not a regular file is ignored", (t) => {
  const root = createTempRoot(t);
  const override = write(root, "AGENTS.override.md", "override");
  fs.mkdirSync(path.join(root, "AGENTS.md"));

  const result = preferAgentsMdContextFiles({ agentsFiles: [{ path: override, content: "override" }] });

  assert.deepEqual(result.agentsFiles, []);
});

test("does not emit the same path twice", (t) => {
  const root = createTempRoot(t);
  const agents = write(root, "AGENTS.md", "agents");

  const result = preferAgentsMdContextFiles({
    agentsFiles: [
      { path: agents, content: "agents" },
      { path: agents, content: "agents" },
    ],
  });

  assert.deepEqual(result.agentsFiles, [{ path: agents, content: "agents" }]);
});
