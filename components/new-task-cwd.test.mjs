import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
test('new task entry points share resolution and validation', () => {
  const shell = read('./AppShell.tsx');
  assert.match(shell, /resolveNewTaskCwd\(/);
  assert.match(shell, /fetch\("\/api\/cwd\/validate"/);
  assert.match(shell, /onNewTaskRequest=\{\(selectedCwd, firstProjectCwd\) => \{ void startNewTask/);
  assert.match(shell, /onNewSession: \(cwd\) => \{ void startNewTask/);
  assert.match(read('./SettingsPage.tsx'), /await save\(\{ mode, cwd: normalizedCwd \}\)/);
});
test('hook refreshes shared state on lifecycle events and initializes consistently', () => {
  const hook = read('../hooks/useNewTaskCwd.ts');
  assert.match(hook, /useState<NewTaskCwdPreference>\(\{ mode: "follow-selection" \}\)/);
  for (const event of ['focus', 'visibilitychange', 'online', 'pageshow']) assert.ok(hook.includes(`"${event}"`));
  assert.match(hook, /method: "PUT"/);
});
