import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createJiti } from "jiti";

delete process.env.PI_WEB_PASSWORD;
delete process.env.PI_WEB_REMEMBER_DAYS;
after(() => {
  delete process.env.PI_WEB_PASSWORD;
  delete process.env.PI_WEB_REMEMBER_DAYS;
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  moduleCache: false,
});

async function loadSubject() {
  return jiti.import("./web-session.ts");
}

function createAgentDir(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-web-session-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

const envState = new WeakMap();

function setEnv(t, key, value) {
  let state = envState.get(t);
  if (!state) {
    state = { original: new Map(), cleanupRegistered: false };
    envState.set(t, state);
  }
  if (!state.original.has(key)) state.original.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  if (!state.cleanupRegistered) {
    state.cleanupRegistered = true;
    t.after(() => {
      for (const [name, previous] of state.original) {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
    });
  }
}

function requestWithCookie(cookie, url = "http://localhost:30141/") {
  return new Request(url, {
    headers: {
      host: "localhost:30141",
      cookie,
    },
  });
}

function cookiePair(setCookie) {
  return setCookie.split(";", 1)[0];
}

test("creates and validates a signed session cookie", async (t) => {
  createAgentDir(t);
  setEnv(t, "PI_WEB_PASSWORD", "correct horse battery staple");
  const { createSessionSetCookie, validateSessionCookie } = await loadSubject();
  const now = 1_700_000_000_000;
  const request = new Request("http://localhost:30141/", { headers: { host: "localhost:30141" } });
  const setCookie = createSessionSetCookie(request, { now });

  assert.ok(setCookie);
  assert.match(
    setCookie,
    /^pi_web_session=v1\.\d+\.[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/,
  );
  assert.doesNotMatch(setCookie, /(?:^|; )Domain=/i);
  assert.doesNotMatch(setCookie, /(?:^|; )Secure(?:$|;)/i);

  const pair = cookiePair(setCookie);
  assert.equal(validateSessionCookie(requestWithCookie(pair), now + 1000), true);
  assert.equal(
    validateSessionCookie(requestWithCookie(`unrelated=value; ${pair}; another=1`), now + 1000),
    true,
  );
  assert.equal(
    validateSessionCookie(requestWithCookie(pair), now + 30 * 24 * 60 * 60 * 1000),
    false,
  );
});

test("honors PI_WEB_REMEMBER_DAYS and ignores invalid values", async (t) => {
  createAgentDir(t);
  setEnv(t, "PI_WEB_PASSWORD", "correct horse battery staple");
  const { createSessionSetCookie, parseRememberDays } = await loadSubject();

  setEnv(t, "PI_WEB_REMEMBER_DAYS", "7");
  assert.equal(parseRememberDays(), 7);
  const setCookie = createSessionSetCookie(
    new Request("http://localhost:30141/", { headers: { host: "localhost:30141" } }),
  );
  assert.ok(setCookie);
  assert.match(setCookie, /Max-Age=604800(?:;|$)/);

  for (const invalid of ["0", "-1", "1.5", "abc", "", " ", "7days"]) {
    assert.equal(parseRememberDays(invalid), 30, invalid);
  }
  setEnv(t, "PI_WEB_REMEMBER_DAYS", undefined);
  assert.equal(parseRememberDays(undefined), 30);
});

test("rejects tampered and malformed session cookies", async (t) => {
  createAgentDir(t);
  setEnv(t, "PI_WEB_PASSWORD", "correct horse battery staple");
  const { createSessionSetCookie, validateSessionCookie } = await loadSubject();
  const request = new Request("http://localhost:30141/", { headers: { host: "localhost:30141" } });
  const setCookie = createSessionSetCookie(request);
  assert.ok(setCookie);
  const pair = cookiePair(setCookie);
  const value = pair.slice("pi_web_session=".length);
  const last = value.at(-1);
  const replacement = last === "A" ? "B" : "A";
  const tampered = `${value.slice(0, -1)}${replacement}`;

  assert.equal(validateSessionCookie(requestWithCookie(`pi_web_session=${tampered}`)), false);
  assert.equal(validateSessionCookie(requestWithCookie("pi_web_session=v1.123.bad")), false);
  assert.equal(validateSessionCookie(requestWithCookie("other_cookie=v1.123.abc")), false);
  assert.equal(validateSessionCookie(requestWithCookie("")), false);
  assert.equal(validateSessionCookie(new Request("http://localhost:30141/")), false);
});

test("rejects expired session cookies", async (t) => {
  createAgentDir(t);
  setEnv(t, "PI_WEB_PASSWORD", "correct horse battery staple");
  const { createSessionSetCookie, validateSessionCookie } = await loadSubject();
  const now = 1_700_000_000_000;
  const request = new Request("http://localhost:30141/", { headers: { host: "localhost:30141" } });
  const setCookie = createSessionSetCookie(request, { now });
  assert.ok(setCookie);
  const pair = cookiePair(setCookie);

  const expiresAt = now + 30 * 24 * 60 * 60 * 1000;
  assert.equal(validateSessionCookie(requestWithCookie(pair), now), true);
  assert.equal(validateSessionCookie(requestWithCookie(pair), expiresAt), false);
  assert.equal(validateSessionCookie(requestWithCookie(pair), expiresAt + 1), false);
});

test("changing PI_WEB_PASSWORD invalidates previously issued cookies", async (t) => {
  createAgentDir(t);
  setEnv(t, "PI_WEB_PASSWORD", "first correct horse password");
  const { createSessionSetCookie, validateSessionCookie } = await loadSubject();
  const request = new Request("http://localhost:30141/", { headers: { host: "localhost:30141" } });
  const setCookie = createSessionSetCookie(request);
  assert.ok(setCookie);
  const pair = cookiePair(setCookie);
  assert.equal(validateSessionCookie(requestWithCookie(pair)), true);

  setEnv(t, "PI_WEB_PASSWORD", "second correct horse password");
  assert.equal(validateSessionCookie(requestWithCookie(pair)), false);

  const nextCookie = createSessionSetCookie(request);
  assert.ok(nextCookie);
  assert.equal(validateSessionCookie(requestWithCookie(cookiePair(nextCookie))), true);
});

test("uses the stored password hash when PI_WEB_PASSWORD is unset and survives a module reload", async (t) => {
  createAgentDir(t);
  const { writeRemoteAccessConfig } = await jiti.import("./remote-access-config.ts");
  const written = writeRemoteAccessConfig({
    allowedHosts: [],
    password: "twelve chars!",
    loopbackRequest: true,
  });
  assert.equal(written.ok, true);

  const first = await loadSubject();
  const request = new Request("http://localhost:30141/", { headers: { host: "localhost:30141" } });
  const setCookie = first.createSessionSetCookie(request);
  assert.ok(setCookie);
  const pair = cookiePair(setCookie);
  assert.equal(first.validateSessionCookie(requestWithCookie(pair)), true);

  const reloaded = await loadSubject();
  assert.equal(reloaded.validateSessionCookie(requestWithCookie(pair)), true);

  const changed = writeRemoteAccessConfig({
    allowedHosts: [],
    password: "another twelve chars!",
    loopbackRequest: true,
  });
  assert.equal(changed.ok, true);
  const afterChange = await loadSubject();
  assert.equal(afterChange.validateSessionCookie(requestWithCookie(pair)), false);
});

test("adds Secure only for HTTPS or an https x-forwarded-proto first value", async (t) => {
  createAgentDir(t);
  setEnv(t, "PI_WEB_PASSWORD", "correct horse battery staple");
  const { createSessionSetCookie, clearSessionSetCookie } = await loadSubject();

  const httpRequest = new Request("http://localhost:30141/", {
    headers: { host: "localhost:30141" },
  });
  const httpsRequest = new Request("https://localhost:30141/", {
    headers: { host: "localhost:30141" },
  });
  const forwardedHttps = new Request("http://localhost:30141/", {
    headers: { host: "localhost:30141", "x-forwarded-proto": "https, http" },
  });
  const forwardedHttp = new Request("http://localhost:30141/", {
    headers: { host: "localhost:30141", "x-forwarded-proto": "http, https" },
  });

  const plain = createSessionSetCookie(httpRequest);
  const secure = createSessionSetCookie(httpsRequest);
  const forwarded = createSessionSetCookie(forwardedHttps);
  const notForwarded = createSessionSetCookie(forwardedHttp);
  assert.ok(plain && secure && forwarded && notForwarded);

  assert.doesNotMatch(plain, /(?:^|; )Secure(?:$|;)/i);
  assert.match(secure, /; Secure$/);
  assert.match(forwarded, /; Secure$/);
  assert.doesNotMatch(notForwarded, /(?:^|; )Secure(?:$|;)/i);

  const clearHttp = clearSessionSetCookie(httpRequest);
  const clearHttps = clearSessionSetCookie(httpsRequest);
  assert.match(clearHttp, /^pi_web_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0$/);
  assert.match(clearHttps, /^pi_web_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0; Secure$/);
});

test("does not create or accept session cookies when no password is configured", async (t) => {
  createAgentDir(t);
  const { createSessionSetCookie, validateSessionCookie, clearSessionSetCookie } = await loadSubject();
  const request = new Request("http://localhost:30141/", { headers: { host: "localhost:30141" } });

  assert.equal(createSessionSetCookie(request), undefined);
  assert.equal(validateSessionCookie(requestWithCookie("pi_web_session=v1.9999999999999.abc")), false);
  assert.match(clearSessionSetCookie(request), /^pi_web_session=;/);
});
