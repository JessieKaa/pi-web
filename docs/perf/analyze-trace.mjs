import zlib from 'node:zlib';
import fs from 'node:fs';

const file = process.argv[2];
const evs = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8')).traceEvents || [];

const rendererPid = (evs.find((e) => e.name === 'thread_name' && e.args.name === 'CrRendererMain') || {}).pid;
const tname = new Map();
for (const e of evs) if (e.name === 'thread_name') tname.set(`${e.pid}:${e.tid}`, e.args.name);

// ---- CPU profile reconstruction (renderer main-process profile stream) ----
const nodes = new Map();
const samples = [];
const chunks = evs.filter((e) => e.name === 'ProfileChunk' && e.pid === rendererPid).sort((a, b) => a.ts - b.ts);
for (const c of chunks) {
  const d = c.args?.data || {};
  const cp = d.cpuProfile || {};
  for (const n of cp.nodes || []) nodes.set(n.id, n);
  const s = cp.samples || [];
  const td = d.timeDeltas || [];
  for (let i = 0; i < s.length; i++) samples.push([s[i], td[i] ?? 0]);
}

function frameOf(id) {
  const n = nodes.get(id);
  if (!n) return null;
  const f = n.callFrame || {};
  return { name: f.functionName || '(anonymous)', url: f.url || '', line: f.lineNumber };
}

const selfByFn = new Map();
let totalUs = 0, idleUs = 0, gcUs = 0, programUs = 0;
for (const [id, dt] of samples) {
  totalUs += dt;
  const fr = frameOf(id);
  if (!fr) continue;
  const base = fr.url ? fr.url.split('/').slice(-1)[0] : '(native)';
  const key = `${fr.name} [${base}:${fr.line}]`;
  if (fr.name === '(idle)') idleUs += dt;
  else if (fr.name === '(garbage collector)') gcUs += dt;
  else if (fr.name === '(program)') programUs += dt;
  if (!fr.name.startsWith('(idle)')) selfByFn.set(key, (selfByFn.get(key) || 0) + dt);
}

const busyUs = totalUs - idleUs;
const ms = (us) => +(us / 1000).toFixed(1);
const pct = (us, of = busyUs) => +((us / of) * 100).toFixed(1);

// wall bounds from renderer main thread tasks
const mt = evs.filter((e) => e.pid === rendererPid && tname.get(`${e.pid}:${e.tid}`) === 'CrRendererMain' && e.ph === 'X' && typeof e.dur === 'number');
const minTs = Math.min(...mt.map((e) => e.ts));
const maxTs = Math.max(...mt.map((e) => e.ts + e.dur));
const wallUs = maxTs - minTs;

console.log('=== Renderer main thread CPU profile ===');
console.log('samples:', samples.length, '| chunks:', chunks.length, '| wall floor:', ms(wallUs), 'ms');
console.log('profiled span:', ms(totalUs), 'ms (idle-inclusive)');
console.log('busy (non-idle):', ms(busyUs), 'ms  =>  main-thread utilization ~', pct(busyUs, totalUs), '%');
console.log('  JS scripting:', ms(busyUs - gcUs - programUs), 'ms =', pct(busyUs - gcUs - programUs), '% of busy');
console.log('  V8 internals/(program):', ms(programUs), 'ms =', pct(programUs), '% of busy');
console.log('  GC:', ms(gcUs), 'ms =', pct(gcUs), '% of busy');

const top = [...selfByFn.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20);
console.log('\n=== Top self-time frames ===');
for (const [k, v] of top) console.log(`${String(ms(v)).padStart(9)} ms ${String(pct(v)).padStart(5)}%  ${k}`);

// Only real JS frames carry a script; the pseudo-frames '(program)' and
// '(garbage collector)' have lineNumber === undefined. Bucketing them into
// '(native)' inflates that row by 3-40x, so exclude them explicitly.
const byFile = new Map();
for (const [k, v] of selfByFn) {
  const name = k.slice(0, k.indexOf(' ['));
  if (name.startsWith('(')) continue;
  const m = k.match(/\[([^\]]*):(\d+)\]$/);
  const f = m ? m[1] : '(vm)'; // native API frames arrive with lineNumber undefined
  byFile.set(f, (byFile.get(f) || 0) + v);
}
console.log('\n=== Self time by script (excludes (program)/(garbage collector)) ===');
for (const [u, v] of [...byFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
  console.log(`${String(ms(v)).padStart(9)} ms ${String(pct(v)).padStart(5)}%  ${u}`);
}

// ---- main thread RunTask wall breakdown by top-level name ----
const runTasks = evs.filter((e) => e.pid === rendererPid && tname.get(`${e.pid}:${e.tid}`) === 'CrRendererMain' && e.ph === 'X' && e.name === 'RunTask');
const durSum = runTasks.reduce((s, e) => s + e.dur, 0);
const sorted = [...runTasks].sort((a, b) => b.dur - a.dur).slice(0, 12);
console.log('\n=== Main thread: top RunTask (wall) ===');
console.log('RunTask count:', runTasks.length, '| total:', ms(durSum), 'ms | mean:', (durSum / runTasks.length).toFixed(2), 'µs');
for (const t of sorted) console.log(`${String(ms(t.dur)).padStart(8)} ms  ${(t.args?.data?.url || t.args?.data?.frame || '').toString().slice(0, 90)}`);
