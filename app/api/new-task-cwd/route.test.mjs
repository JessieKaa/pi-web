import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJiti } from 'jiti';
const dir = mkdtempSync(join(tmpdir(), 'new-task-cwd-'));
const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = dir;
after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; rmSync(dir, { recursive: true, force: true }); });
const jiti = createJiti(import.meta.url, { alias: { '@': process.cwd() }, moduleCache: false });
const route = await jiti.import('./route.ts');
const { getAdditionalAllowedRoots } = await jiti.import('../../../lib/allowed-roots.ts');
const req = (method, body, headers = {}) => new Request('http://localhost:30141/api/new-task-cwd', { method, headers: { Host: 'localhost:30141', Origin: 'http://localhost:30141', 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
test('shared preference round trip and root registration', async () => {
  assert.deepEqual(await (await route.GET(req('GET'))).json(), { mode: 'follow-selection' });
  const response = await route.PUT(req('PUT', { mode: 'configured', cwd: dir }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { mode: 'configured', cwd: dir });
  assert.deepEqual(await (await route.GET(req('GET'))).json(), { mode: 'configured', cwd: dir });
  assert.ok(getAdditionalAllowedRoots().has(dir));
  assert.deepEqual(await (await route.PUT(req('PUT', { mode: 'follow-selection', cwd: dir }))).json(), { mode: 'follow-selection' });
});
test('rejects invalid input and untrusted requests', async () => {
  const file = join(dir, 'file'); writeFileSync(file, 'x');
  for (const body of [{}, { mode: 'bogus' }, { mode: 'configured' }, { mode: 'configured-fallback', cwd: file }, { mode: 'configured', cwd: join(dir, 'missing') }]) assert.equal((await route.PUT(req('PUT', body))).status, 400);
  assert.equal((await route.GET(req('GET', undefined, { Origin: 'http://evil.example' }))).status, 403);
  assert.equal((await route.PUT(req('PUT', {}, { Origin: 'http://evil.example' }))).status, 403);
  assert.equal((await route.PUT(req('PUT', {}, { 'Content-Type': 'text/plain' }))).status, 415);
});
