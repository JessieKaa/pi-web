import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createJiti } from "jiti";

const agentDir = mkdtempSync(join(tmpdir(), "pi-web-tanstack-security-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_WEB_PASSWORD;
delete process.env.PI_WEB_REMEMBER_DAYS;
after(() => {
  delete process.env.PI_WEB_PASSWORD;
  delete process.env.PI_WEB_REMEMBER_DAYS;
  rmSync(agentDir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  moduleCache: false,
});

const cases = [
  {
    name: "rejects an untrusted API host as JSON",
    request: new Request("http://localhost:30141/api/sessions", {
      headers: { host: "attacker.example:30141", origin: "http://attacker.example:30141" },
    }),
    status: 403,
    contentType: "application/json",
    body: { error: "Untrusted API request" },
  },
  {
    name: "rejects an untrusted root host as text",
    request: new Request("http://localhost:30141/", {
      headers: { host: "attacker.example:30141" },
    }),
    status: 403,
    contentType: "text/plain",
    body: "Untrusted request",
  },
];

test("request security rejects untrusted hosts with the legacy response matrix", async () => {
  const { getRequestSecurityRejection } = await jiti.import("./request-security.ts");
  for (const c of cases) {
    const response = getRequestSecurityRejection(c.request);
    assert.ok(response, `${c.name}: expected a rejection response`);
    assert.equal(response.status, c.status, c.name);
    if (c.contentType === "text/plain") {
      assert.ok(
        response.headers.get("content-type")?.startsWith("text/plain"),
        `${c.name}: expected a text content type`,
      );
    } else {
      assert.equal(response.headers.get("content-type"), c.contentType, c.name);
    }
    assert.deepEqual(
      c.contentType === "application/json" ? await response.json() : await response.text(),
      c.body,
      c.name,
    );
  }
});

test("request security requires Basic Auth when PI_WEB_PASSWORD is enabled", async () => {
  const { getRequestSecurityRejection } = await jiti.import("./request-security.ts");
  process.env.PI_WEB_PASSWORD = "correct horse battery staple";
  try {
    const response = getRequestSecurityRejection(new Request("http://localhost:30141/", {
      headers: { host: "localhost:30141" },
    }));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(
      response.headers.get("www-authenticate"),
      'Basic realm="Pi Web", charset="UTF-8"',
    );
    assert.equal(await response.text(), "Authentication required");
  } finally {
    delete process.env.PI_WEB_PASSWORD;
  }
});

test("request security allows trusted roots and APIs", async () => {
  const { getRequestSecurityRejection } = await jiti.import("./request-security.ts");
  const trusted = [
    new Request("http://localhost:30141/", { headers: { host: "localhost:30141" } }),
    new Request("http://localhost:30141/api/sessions", {
      headers: { host: "localhost:30141", origin: "http://localhost:30141" },
    }),
  ];
  for (const request of trusted) {
    assert.equal(getRequestSecurityRejection(request), undefined);
  }
});

test("request security accepts valid Basic Auth", async () => {
  const { getRequestSecurityRejection } = await jiti.import("./request-security.ts");
  process.env.PI_WEB_PASSWORD = "correct horse battery staple";
  try {
    const authorization = `Basic ${Buffer.from("pi:correct horse battery staple").toString("base64")}`;
    const request = new Request("http://localhost:30141/", {
      headers: { host: "localhost:30141", authorization },
    });
    assert.equal(getRequestSecurityRejection(request), undefined);
  } finally {
    delete process.env.PI_WEB_PASSWORD;
  }
});

test("request security bypasses static PWA assets like the former proxy matcher", async () => {
  const { getRequestSecurityRejection } = await jiti.import("./request-security.ts");
  process.env.PI_WEB_PASSWORD = "correct horse battery staple";
  try {
    const untrustedHost = "attacker.example:30141";
    for (const pathname of [
      "/sw.js",
      "/manifest.webmanifest",
      "/offline.html",
      "/icons/icon-192.png",
      "/_build/app.js",
    ]) {
      const request = new Request(`http://localhost:30141${pathname}`, {
        headers: { host: untrustedHost },
      });
      assert.equal(
        getRequestSecurityRejection(request),
        undefined,
        `${pathname} must bypass the security bridge`,
      );
    }
  } finally {
    delete process.env.PI_WEB_PASSWORD;
  }
});

test("request security allows HTTPS proxy scheme mismatch when Host matches Origin host", async () => {
  const { getRequestSecurityRejection } = await jiti.import("./request-security.ts");
  const response = getRequestSecurityRejection(new Request("https://localhost:30141/api/agent/new", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://localhost:30141",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
  }));
  assert.equal(response, undefined);
});

test("request security returns a session cookie after valid Basic Auth", async () => {
  const { getRequestSecurityResult } = await jiti.import("./request-security.ts");
  process.env.PI_WEB_PASSWORD = "correct horse battery staple";
  try {
    const authorization = `Basic ${Buffer.from("pi:correct horse battery staple").toString("base64")}`;
    const request = new Request("http://localhost:30141/", {
      headers: { host: "localhost:30141", authorization },
    });
    const result = getRequestSecurityResult(request);
    assert.equal(result.rejection, undefined);
    assert.match(
      result.setSessionCookie,
      /^pi_web_session=v1\.\d+\.[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/,
    );
    assert.doesNotMatch(result.setSessionCookie, /(?:^|; )Secure(?:$|;)/i);
  } finally {
    delete process.env.PI_WEB_PASSWORD;
  }
});

test("request security accepts a valid session cookie without Basic Auth", async () => {
  const { getRequestSecurityResult } = await jiti.import("./request-security.ts");
  process.env.PI_WEB_PASSWORD = "correct horse battery staple";
  try {
    const authorization = `Basic ${Buffer.from("pi:correct horse battery staple").toString("base64")}`;
    const basicRequest = new Request("http://localhost:30141/", {
      headers: { host: "localhost:30141", authorization },
    });
    const issued = getRequestSecurityResult(basicRequest).setSessionCookie;
    assert.ok(issued);
    const cookiePair = issued.split(";", 1)[0];

    const cookieRequest = new Request("http://localhost:30141/api/sessions", {
      headers: {
        host: "localhost:30141",
        origin: "http://localhost:30141",
        "sec-fetch-site": "same-origin",
        cookie: `other=1; ${cookiePair}`,
      },
    });
    const result = getRequestSecurityResult(cookieRequest);
    assert.equal(result.rejection, undefined);
    assert.equal(result.setSessionCookie, undefined);
  } finally {
    delete process.env.PI_WEB_PASSWORD;
  }
});

test("request security rejects expired and tampered session cookies", async () => {
  const { getRequestSecurityResult } = await jiti.import("./request-security.ts");
  const { createSessionSetCookie } = await jiti.import("./web-session.ts");
  process.env.PI_WEB_PASSWORD = "correct horse battery staple";
  try {
    const authorization = `Basic ${Buffer.from("pi:correct horse battery staple").toString("base64")}`;
    const basicRequest = new Request("http://localhost:30141/", {
      headers: { host: "localhost:30141", authorization },
    });
    const issued = getRequestSecurityResult(basicRequest).setSessionCookie;
    assert.ok(issued);
    const pair = issued.split(";", 1)[0];
    const value = pair.slice("pi_web_session=".length);
    const last = value.at(-1);
    const replacement = last === "A" ? "B" : "A";
    const tamperedPair = `pi_web_session=${value.slice(0, -1)}${replacement}`;

    const expiredCookie = createSessionSetCookie(basicRequest, {
      now: Date.now() - 31 * 24 * 60 * 60 * 1000,
    });
    assert.ok(expiredCookie);
    const expiredPair = expiredCookie.split(";", 1)[0];

    for (const cookie of [tamperedPair, expiredPair]) {
      const result = getRequestSecurityResult(new Request("http://localhost:30141/", {
        headers: { host: "localhost:30141", cookie },
      }));
      assert.ok(result.rejection, cookie);
      assert.equal(result.rejection.status, 401, cookie);
      assert.equal(result.setSessionCookie, undefined, cookie);
      assert.equal(
        result.rejection.headers.get("www-authenticate"),
        'Basic realm="Pi Web", charset="UTF-8"',
        cookie,
      );
    }
  } finally {
    delete process.env.PI_WEB_PASSWORD;
  }
});

test("request security still rejects cross-site origins with a valid session cookie", async () => {
  const { getRequestSecurityResult } = await jiti.import("./request-security.ts");
  process.env.PI_WEB_PASSWORD = "correct horse battery staple";
  try {
    const authorization = `Basic ${Buffer.from("pi:correct horse battery staple").toString("base64")}`;
    const basicRequest = new Request("http://localhost:30141/", {
      headers: { host: "localhost:30141", authorization },
    });
    const issued = getRequestSecurityResult(basicRequest).setSessionCookie;
    assert.ok(issued);
    const cookiePair = issued.split(";", 1)[0];

    const result = getRequestSecurityResult(new Request("http://localhost:30141/api/sessions", {
      method: "POST",
      headers: {
        host: "localhost:30141",
        origin: "https://attacker.example",
        "sec-fetch-site": "cross-site",
        cookie: cookiePair,
      },
    }));
    assert.ok(result.rejection);
    assert.equal(result.rejection.status, 403);
    assert.equal(result.setSessionCookie, undefined);
    assert.deepEqual(await result.rejection.json(), { error: "Untrusted API request" });
  } finally {
    delete process.env.PI_WEB_PASSWORD;
  }
});

test("request security does not issue or accept session cookies when password auth is disabled", async () => {
  const { getRequestSecurityResult } = await jiti.import("./request-security.ts");
  const authorization = `Basic ${Buffer.from("pi:anything").toString("base64")}`;
  const withBasic = getRequestSecurityResult(new Request("http://localhost:30141/", {
    headers: { host: "localhost:30141", authorization },
  }));
  assert.equal(withBasic.rejection, undefined);
  assert.equal(withBasic.setSessionCookie, undefined);

  const withCookie = getRequestSecurityResult(new Request("http://localhost:30141/", {
    headers: { host: "localhost:30141", cookie: "pi_web_session=v1.9999999999999.abc" },
  }));
  assert.equal(withCookie.rejection, undefined);
  assert.equal(withCookie.setSessionCookie, undefined);
});

test("global middleware registers request security before filtered server-function CSRF", async () => {
  const startSource = await readFile(new URL("../src/start.ts", import.meta.url), "utf8");
  assert.match(startSource, /requestMiddleware/);
  assert.match(startSource, /handlerType === "serverFn"/);
  const securityIndex = startSource.indexOf("requestSecurityMiddleware");
  const csrfIndex = startSource.indexOf("serverFunctionCsrfMiddleware");
  assert.ok(securityIndex >= 0 && csrfIndex > securityIndex, "security middleware must precede CSRF middleware");
});
