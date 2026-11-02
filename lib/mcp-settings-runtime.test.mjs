import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const workerRoot = process.env.PI_WEB_MCP_TEST_ROOT;

// Import the real SDK only in a child whose HOME and agent directory are disposable.
// Node's permission model also prevents SDK/Jiti writes outside the sandbox and
// prevents launching stdio servers. No session, model, or MCP connection is needed.
if (!workerRoot) {
  test("MCP settings work with the installed SDK in a write-restricted sandbox", (t) => {
    const root = mkdtempSync(join(tmpdir(), "pi-web-mcp-runtime-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, "home");
    mkdirSync(home);
    const result = spawnSync(process.execPath, [
      "--experimental-strip-types",
      "--experimental-permission",
      "--allow-fs-read=*",
      `--allow-fs-write=${root}`,
      fileURLToPath(import.meta.url),
    ], {
      cwd: root,
      env: {
        ...process.env,
        // Avoid inheriting the parent node:test runner's binary IPC reporter.
        NODE_TEST_CONTEXT: undefined,
        PI_WEB_MCP_TEST_ROOT: root,
        PI_OFFLINE: "1",
        PI_CODING_AGENT_DIR: join(root, "agent"),
        PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        TMPDIR: root,
        TMP: root,
        TEMP: root,
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    for (const line of result.stdout.trim().split("\n")) {
      if (/^\s*(?:ok |not ok |# (?:Installed|tests |pass |fail |todo ))/.test(line)) t.diagnostic(line.trim());
    }
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  });
} else {
  // fsCache:false keeps Jiti's transform cache inside the process. Its TS loader
  // resolves the production modules' extensionless imports without SDK mocks.
  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url, { fsCache: false });
  const { listMcpServers, mutateMcpServer } = await jiti.import("./mcp-settings.ts");
  const { getAgentDir, ProjectTrustStore, VERSION } = await import("@earendil-works/pi-coding-agent");

  function fixture(name) {
    const root = join(workerRoot, name);
    const cwd = join(root, "project");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = agentDir;
    assert.equal(getAgentDir(), agentDir);
    return { cwd, agentDir, globalPath: join(agentDir, "mcp.json"), projectPath: join(cwd, ".pi", "mcp.json") };
  }

  function writeJson(path, data) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(data, null, 4)}\n`);
  }

  const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
  const server = (result, name) => {
    const found = result.servers.find((entry) => entry.name === name);
    assert.ok(found, `expected server ${name}: ${JSON.stringify(result)}`);
    return found;
  };

  test("real SDK MCP settings runtime", async (t) => {
    t.diagnostic(`Installed pi-coding-agent: ${VERSION}`);
    const networkAttempts = [];
    const denyNetwork = (...args) => {
      networkAttempts.push(args);
      throw new Error("network is forbidden in MCP settings config tests");
    };
    t.mock.method(globalThis, "fetch", denyNetwork);
    t.mock.method(Socket.prototype, "connect", denyNetwork);
    t.after(() => assert.deepEqual(networkAttempts, [], "settings operations must stay offline"));

    await t.test("sandbox enforcement and empty list use the actual SDK export paths", () => {
      const { cwd, globalPath } = fixture("empty");
      assert.equal(process.env.PI_OFFLINE, "1");
      assert.equal(process.permission.has("fs.write", globalPath), true);
      assert.equal(process.permission.has("fs.write", dirname(workerRoot)), false);
      assert.equal(process.permission.has("child"), false);
      assert.throws(() => writeFileSync(join(dirname(workerRoot), "pi-web-mcp-forbidden"), "probe"), {
        code: "ERR_ACCESS_DENIED",
      });
      assert.deepEqual(listMcpServers(cwd), {
        cwd, trusted: true, requiresTrust: false, servers: [], errors: [], login: undefined,
      });
      assert.equal(existsSync(globalPath), false, "listing must not create mcp.json");
    });

    await t.test("JSON add, replace, toggle, every exposure, and remove preserve unrelated config", async () => {
      const { cwd, globalPath, projectPath } = fixture("global");
      const keep = { url: "https://keep.invalid/mcp", enabled: false, description: "preserve me" };
      writeJson(globalPath, { autoEnableCodemode: false, extra: { keep: true }, mcpServers: { keep } });
      const config = {
        command: "pi-web-mcp-test-must-never-execute",
        args: ["--stdio", "argument with spaces"],
        env: { TOKEN: "${SANDBOX_TOKEN}" },
        description: "local fixture",
        toolExposure: { dangerous: "hidden" },
      };
      let result = await mutateMcpServer({ cwd, action: "add", name: "  local  ", paste: JSON.stringify(config) });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(server(result, "local"), {
        name: "local", scope: "global", source: globalPath, enabled: true,
        exposure: "codemode", transport: `${config.command} --stdio argument with spaces`, editable: true,
      });
      assert.deepEqual(readJson(globalPath).mcpServers.local, config);
      result = await mutateMcpServer({ cwd, action: "toggle", name: "local" });
      assert.equal(server(result, "local").enabled, false);
      assert.equal(readJson(globalPath).mcpServers.local.enabled, false);
      result = await mutateMcpServer({ cwd, action: "toggle", name: "local", enabled: true });
      assert.equal(server(result, "local").enabled, true);
      assert.equal(Object.hasOwn(readJson(globalPath).mcpServers.local, "enabled"), false);
      for (const exposure of ["direct", "deferred", "hidden", "codemode"]) {
        result = await mutateMcpServer({ cwd, action: "exposure", name: "local", exposure });
        assert.equal(server(result, "local").exposure, exposure);
        assert.deepEqual(result.errors, []);
        const persisted = readJson(globalPath).mcpServers.local;
        assert.equal(persisted.exposure, exposure === "codemode" ? undefined : exposure);
        assert.deepEqual(persisted.toolExposure, config.toolExposure);
      }
      const replacement = { url: "https://replacement.invalid/mcp", enabled: false };
      result = await mutateMcpServer({
        cwd, action: "add", name: "local", exposure: "direct",
        paste: JSON.stringify({ mcpServers: { copiedName: replacement } }),
      });
      assert.equal(server(result, "local").transport, replacement.url);
      assert.deepEqual(readJson(globalPath).mcpServers.local, { ...replacement, exposure: "direct" });
      result = await mutateMcpServer({ cwd, action: "remove", name: "local" });
      assert.deepEqual(result.servers.map((entry) => entry.name), ["keep"]);
      assert.deepEqual(readJson(globalPath), { autoEnableCodemode: false, extra: { keep: true }, mcpServers: { keep } });
      assert.match(readFileSync(globalPath, "utf8"), /\n {4}"autoEnableCodemode"/);
      assert.equal(existsSync(projectPath), false);
    });

    await t.test("bare URL and command adds execute the SDK CLI config API without connecting", async () => {
      const { cwd, globalPath } = fixture("cli");
      let result = await mutateMcpServer({
        cwd, action: "add", name: "remote", paste: "https://remote.invalid/mcp", exposure: "deferred",
      });
      assert.equal(server(result, "remote").exposure, "deferred");
      result = await mutateMcpServer({
        cwd, action: "add", name: "stdio", paste: "pi-web-mcp-test-must-never-execute --stdio --flag=value", exposure: "hidden",
      });
      assert.equal(server(result, "stdio").exposure, "hidden");
      assert.deepEqual(readJson(globalPath).mcpServers.stdio, {
        command: "pi-web-mcp-test-must-never-execute", args: ["--stdio", "--flag=value"], exposure: "hidden",
      });
      for (const name of ["remote", "stdio"]) {
        await mutateMcpServer({ cwd, action: "toggle", name, enabled: false });
      }
      // Checking only disabled entries exercises runMcpCommand(list --json) safely.
      result = await mutateMcpServer({ cwd, action: "check", name: "remote" });
      assert.equal(result.exitCode, 0);
      assert.deepEqual(JSON.parse(result.output).servers.map(({ name, state }) => ({ name, state })), [
        { name: "remote", state: "disabled" }, { name: "stdio", state: "disabled" },
      ]);
      assert.deepEqual(result.errors, []);
      result = await mutateMcpServer({ cwd, action: "logout", name: "remote" });
      assert.equal(result.exitCode, 0);
      assert.match(result.output, /No stored credentials/);
    });

    await t.test("untrusted project config is hidden and project mutations leave files unchanged", async () => {
      const { cwd, agentDir, globalPath, projectPath } = fixture("untrusted");
      writeJson(globalPath, { mcpServers: { global: { url: "https://global.invalid/mcp" } } });
      writeJson(projectPath, { mcpServers: { project: { command: "must-never-execute" } } });
      const before = [readFileSync(globalPath, "utf8"), readFileSync(projectPath, "utf8")];
      const result = listMcpServers(cwd);
      assert.equal(result.trusted, false);
      assert.equal(result.requiresTrust, true);
      assert.deepEqual(result.servers.map((entry) => entry.name), ["global"]);
      for (const action of ["add", "remove", "toggle", "exposure", "login", "logout"]) {
        await assert.rejects(mutateMcpServer({
          cwd, scope: "project", action, name: "project", paste: '{"command":"must-never-execute"}', exposure: "direct",
        }), /project must be trusted/);
      }
      assert.deepEqual([readFileSync(globalPath, "utf8"), readFileSync(projectPath, "utf8")], before);
      assert.equal(new ProjectTrustStore(agentDir).get(cwd), null);
    });

    await t.test("trust persists and project overrides are edited in their defining file", async () => {
      const { cwd, agentDir, globalPath, projectPath } = fixture("trusted");
      const global = { url: "https://global.invalid/mcp", enabled: false };
      writeJson(globalPath, { mcpServers: { shared: global } });
      writeJson(projectPath, { autoEnableCodemode: true, mcpServers: {} });
      let result = await mutateMcpServer({ cwd, action: "trust", trust: true });
      assert.equal(result.trusted, true);
      assert.equal(new ProjectTrustStore(agentDir).get(cwd), true);
      assert.equal(readJson(join(agentDir, "trust.json"))[cwd], true);
      const globalBefore = readFileSync(globalPath, "utf8");
      result = await mutateMcpServer({
        cwd, action: "add", scope: "project", name: "shared", paste: "https://project.invalid/mcp", exposure: "direct",
      });
      assert.deepEqual(result.errors, []);
      assert.equal(server(result, "shared").scope, "project");
      assert.equal(server(result, "shared").source, projectPath);
      assert.equal(server(result, "shared").transport, "https://project.invalid/mcp");
      await mutateMcpServer({ cwd, action: "toggle", name: "shared", enabled: false });
      await mutateMcpServer({ cwd, action: "exposure", name: "shared", exposure: "hidden" });
      assert.deepEqual(readJson(projectPath).mcpServers.shared, {
        url: "https://project.invalid/mcp", exposure: "hidden", enabled: false,
      });
      result = await mutateMcpServer({ cwd, action: "remove", name: "shared" });
      assert.equal(server(result, "shared").scope, "global");
      await mutateMcpServer({
        cwd, action: "add", scope: "project", name: "local",
        paste: JSON.stringify({ command: "must-never-execute", args: ["--fixture"], enabled: false }),
      });
      assert.equal(server(listMcpServers(cwd), "local").source, projectPath);
      await mutateMcpServer({ cwd, action: "remove", name: "local" });
      assert.equal(readFileSync(globalPath, "utf8"), globalBefore);
      assert.deepEqual(readJson(projectPath), { autoEnableCodemode: true, mcpServers: {} });
    });

    await t.test("explicit trust persists before a project's first MCP config is written", async (t) => {
      const originalWriteFile = fs.writeFileSync;
      let pendingWrite;
      let checkedWrites = 0;
      // Observe the real SDK write while preserving its actual implementation.
      t.mock.method(fs, "writeFileSync", (path, ...args) => {
        if (pendingWrite && path === pendingWrite.projectPath) {
          assert.equal(new ProjectTrustStore(pendingWrite.agentDir).get(pendingWrite.cwd), true);
          checkedWrites++;
        }
        return originalWriteFile(path, ...args);
      });
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      for (const [kind, paste] of [
        ["json", JSON.stringify({ command: "must-never-execute", enabled: false })],
        ["command", "must-never-execute --fixture"],
        ["url", "https://first.invalid/mcp"],
      ]) {
        const { cwd, agentDir, projectPath } = fixture(`first-project-config-${kind}`);
        pendingWrite = { cwd, agentDir, projectPath };
        if (kind === "url") new ProjectTrustStore(agentDir).set(dirname(cwd), false);
        assert.equal(listMcpServers(cwd).requiresTrust, false);
        const result = await mutateMcpServer({
          cwd, action: "add", scope: "project", trust: true, name: "first", paste,
        });
        assert.equal(existsSync(projectPath), true);
        assert.equal(result.trusted, true);
        assert.equal(new ProjectTrustStore(agentDir).get(cwd), true);
        assert.equal(server(result, "first").source, projectPath);
        if (kind === "url") assert.equal(new ProjectTrustStore(agentDir).get(dirname(cwd)), false);
      }
      assert.equal(checkedWrites, 3);
    });

    await t.test("ordinary clean projects acquire no implicit saved trust decision", async () => {
      const { cwd, agentDir, projectPath } = fixture("first-project-config-without-trust");
      assert.equal(listMcpServers(cwd).trusted, true);
      const result = await mutateMcpServer({
        cwd, action: "add", scope: "project", name: "first", paste: "must-never-execute --fixture",
      });
      assert.equal(existsSync(projectPath), true);
      assert.equal(new ProjectTrustStore(agentDir).get(cwd), null);
      assert.equal(result.trusted, false);
      assert.equal(result.requiresTrust, true);
      assert.deepEqual(result.servers, []);
    });

    await t.test("explicit trust-only requests persist for clean projects", async () => {
      const { cwd, agentDir, projectPath } = fixture("trust-clean-project");
      const result = await mutateMcpServer({ cwd, action: "trust", trust: true });
      assert.equal(result.trusted, true);
      assert.equal(result.requiresTrust, false);
      assert.equal(new ProjectTrustStore(agentDir).get(cwd), true);
      assert.equal(existsSync(projectPath), false);
    });

    await t.test("rejected project adds preserve a saved refusal even when trust was requested", async () => {
      const { cwd, agentDir, projectPath } = fixture("rejected-project-trust");
      writeJson(projectPath, { mcpServers: { existing: { command: "must-never-execute" } } });
      new ProjectTrustStore(agentDir).set(cwd, false);
      const projectBefore = readFileSync(projectPath, "utf8");
      const trustBefore = readFileSync(join(agentDir, "trust.json"), "utf8");
      for (const options of [
        { name: "first", paste: "{" },
        { name: "first", paste: "{}" },
        { name: "first", paste: JSON.stringify({ url: "https://auth.invalid/mcp", auth: { provider: "anthropic" } }) },
        { name: "invalid/name", paste: "must-never-execute" },
        { name: "first", paste: JSON.stringify({ command: "must-never-execute", args: "invalid" }) },
        { name: "first", paste: "https://bad url/mcp" },
        { name: "first", paste: "must-never-execute", exposure: "invalid" },
      ]) {
        await assert.rejects(mutateMcpServer({ cwd, action: "add", scope: "project", trust: true, ...options }));
        assert.equal(readFileSync(projectPath, "utf8"), projectBefore);
        assert.equal(readFileSync(join(agentDir, "trust.json"), "utf8"), trustBefore);
        assert.equal(listMcpServers(cwd).trusted, false);
        assert.deepEqual(listMcpServers(cwd).servers, []);
      }
    });

    await t.test("project provider-auth is rejected on mutation and skipped on SDK load", async () => {
      const { cwd, globalPath, projectPath } = fixture("auth");
      writeJson(projectPath, { mcpServers: {} });
      await mutateMcpServer({ cwd, action: "trust", trust: true });
      const config = { url: "https://auth.invalid/mcp", auth: { provider: "anthropic" } };
      const before = readFileSync(projectPath, "utf8");
      for (const pasted of [config, { mcpServers: { copied: config } }]) {
        await assert.rejects(mutateMcpServer({
          cwd, action: "add", scope: "project", name: "forbidden", paste: JSON.stringify(pasted),
        }), /project mcp\.json cannot set auth/);
        assert.equal(readFileSync(projectPath, "utf8"), before);
        assert.equal(existsSync(globalPath), false);
      }
      let result = await mutateMcpServer({ cwd, action: "add", name: "allowed", paste: JSON.stringify(config) });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(readJson(globalPath).mcpServers.allowed.auth, config.auth);
      writeJson(projectPath, { mcpServers: { injected: config } });
      result = listMcpServers(cwd);
      assert.deepEqual(result.servers.map((entry) => entry.name), ["allowed"]);
      assert.equal(result.errors.length, 1);
      assert.match(result.errors[0], /auth is only allowed in the global mcp\.json/);
    });

    await t.test("invalid input and missing servers fail without changing config", async () => {
      const { cwd, globalPath } = fixture("invalid");
      writeJson(globalPath, { mcpServers: { keep: { command: "must-never-execute", enabled: false } } });
      const before = readFileSync(globalPath, "utf8");
      for (const options of [
        { action: "add", paste: "{}" },
        { action: "add", name: "bad", paste: "{}" },
        { action: "add", name: "bad", paste: "{" },
        { action: "add", name: "bad", paste: "" },
        { action: "remove", name: "missing" },
        { action: "toggle", name: "missing" },
        { action: "exposure", name: "keep" },
      ]) {
        await assert.rejects(mutateMcpServer({ cwd, ...options }));
        assert.equal(readFileSync(globalPath, "utf8"), before);
      }
    });
  });
}
