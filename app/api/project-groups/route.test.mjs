import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJiti } from 'jiti';
const dir = mkdtempSync(join(tmpdir(), 'groups-route-')); const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = dir;
after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; rmSync(dir, { recursive: true, force: true }); });
const route = await createJiti(import.meta.url, { alias: { '@': process.cwd() }, moduleCache: false }).import('./route.ts');
const req = (method, body, suffix = '', headers = {}) => new Request(`http://localhost:30141/api/project-groups${suffix}`, { method, headers: { Host: 'localhost:30141', Origin: 'http://localhost:30141', 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const a = { id: 'g-aaaaaa', name: 'A', order: 0 }, b = { id: 'g-bbbbbb', name: 'B', order: 1 };
test('CRUD, reordering and membership cleanup', async () => {
  assert.deepEqual(await (await route.GET(req('GET'))).json(), { groups: [], members: {} });
  assert.deepEqual(await (await route.PUT(req('PUT', { groups: [a, b] }))).json(), { groups: [a, b], members: {} });
  assert.deepEqual((await (await route.PATCH(req('PATCH', { path: '/a', groupId: a.id }))).json()).members, { '/a': a.id });
  await route.PATCH(req('PATCH', { path: '/b', groupId: b.id }));
  const renamed = { ...b, name: 'Renamed', order: 0 };
  assert.deepEqual(await (await route.PUT(req('PUT', { groups: [renamed] }))).json(), { groups: [renamed], members: { '/b': b.id } });
  assert.deepEqual((await (await route.PATCH(req('PATCH', { path: '/b', groupId: null }))).json()).members, {});
  await route.PATCH(req('PATCH', { path: '/b', groupId: b.id }));
  assert.deepEqual(await (await route.DELETE(req('DELETE', undefined, `?id=${b.id}`))).json(), { groups: [], members: {} });
});
test('malformed and security responses', async () => {
  for (const [method, body, suffix] of [['PUT', {}, ''], ['PUT', { groups: [a, a] }, ''], ['PATCH', { path: 'relative', groupId: null }, ''], ['PATCH', { path: '/x', groupId: a.id }, ''], ['DELETE', undefined, '']]) assert.equal((await route[method](req(method, body, suffix))).status, 400);
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) assert.equal((await route[method](req(method, undefined, '', { Origin: 'http://evil.example' }))).status, 403);
  for (const method of ['PUT', 'PATCH']) assert.equal((await route[method](req(method, {}, '', { 'Content-Type': 'text/plain' }))).status, 415);
});

test("a stale full-list replace is rejected instead of dropping another browser's groups", async () => {
  const created = await (await route.PUT(new Request("http://localhost:30141/api/project-groups", {
    method: "PUT", headers: { Host: "localhost:30141", Origin: "http://localhost:30141", "Content-Type": "application/json" },
    body: JSON.stringify({ groups: [
      { id: "g-aaaaaa", name: "A", order: 0 },
      { id: "g-bbbbbb", name: "B", order: 1 },
    ] }),
  }))).json();
  assert.equal(created.groups.length, 2);

  const stale = await route.PUT(new Request("http://localhost:30141/api/project-groups", {
    method: "PUT", headers: { Host: "localhost:30141", Origin: "http://localhost:30141", "Content-Type": "application/json" },
    body: JSON.stringify({
      groups: [{ id: "g-aaaaaa", name: "A renamed", order: 0 }],
      expectedGroupIds: ["g-aaaaaa"],
    }),
  }));
  assert.equal(stale.status, 409);
  const body = await stale.json();
  assert.equal(body.groups.length, 2, "the other browser's group survives");
  assert.ok(body.groups.some((group) => group.id === "g-bbbbbb"));
});
