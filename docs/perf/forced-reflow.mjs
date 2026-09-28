import zlib from 'node:zlib';
import fs from 'node:fs';
const evs = JSON.parse(zlib.gunzipSync(fs.readFileSync(process.argv[2])).toString('utf8')).traceEvents || [];
const rendererPid = (evs.find((e) => e.name === 'thread_name' && e.args.name === 'CrRendererMain') || {}).pid;
const main = evs.filter((e) => e.pid === rendererPid && e.ph === 'X' && typeof e.dur === 'number');

// layout-ish events
const lay = main.filter((e) => /^(Layout|UpdateLayoutTree|RecalculateStyles|HitTest|PrePaint|Paint)$/.test(e.name));
const byName = {};
for (const e of lay) { byName[e.name] = byName[e.name] || { n: 0, dur: 0 }; byName[e.name].n++; byName[e.name].dur += e.dur; }
console.log('=== layout/paint events (main thread) ===');
for (const [n, v] of Object.entries(byName).sort((a, b) => b[1].dur - a[1].dur)) console.log(`${(v.dur/1000).toFixed(1).padStart(8)} ms  x${String(v.n).padStart(5)}  ${n}`);

// biggest Layout events
const bigLayout = lay.filter((e) => e.name === 'Layout' || e.name === 'UpdateLayoutTree').sort((a, b) => b.dur - a.dur).slice(0, 8);
console.log('\n=== biggest Layout / UpdateLayoutTree ===');
for (const e of bigLayout) console.log(`${(e.dur/1000).toFixed(2).padStart(7)} ms  ts=${e.ts}  ${e.name}  ${e.args?.beginData?.dirtyObjects ?? ''} dirty`);

// JS frames that contain or immediately precede the forced layout: find script frames overlapping
const scriptFrames = main.filter((e) => e.args?.data?.functionName || e.args?.data?.url);
console.log('\n=== JS frames overlapping the biggest layout events ===');
for (const e of bigLayout.slice(0, 4)) {
  const overlapping = scriptFrames.filter((f) => f.ts <= e.ts && f.ts + f.dur >= e.ts + e.dur && f.dur > e.dur)
    .sort((a, b) => a.dur - b.dur).slice(0, 6);
  console.log(`\nlayout ${(e.dur/1000).toFixed(2)} ms at ${e.ts}`);
  for (const f of overlapping) console.log(`   ${(f.dur/1000).toFixed(2).padStart(8)} ms  ${f.args.data.functionName || '(anon)'} [${(f.args.data.url||'').split('/').pop()}:${f.args.data.lineNumber}]`);
}

// top-level tasks > 30ms with their notable children
const roots = main.filter((e) => e.name === 'RunTask' || e.name === 'ThreadControllerImpl::RunTask');
const tasks = roots.filter((e) => e.dur > 30000).sort((a, b) => b.dur - a.dur).slice(0, 6);
console.log('\n=== tasks > 30 ms ===');
for (const t of tasks) {
  const inner = main.filter((f) => f.ts >= t.ts && f.ts + f.dur <= t.ts + t.dur && f.ph === 'X' && f.dur > 3000 && f !== t)
    .sort((a, b) => b.dur - a.dur).slice(0, 8);
  console.log(`\ntask ${(t.dur/1000).toFixed(1)} ms  ts=${t.ts}`);
  for (const f of inner) console.log(`   ${(f.dur/1000).toFixed(2).padStart(8)} ms  ${f.name}${f.args?.data?.functionName ? ' :: ' + f.args.data.functionName : ''}${f.args?.data?.url ? ' [' + f.args.data.url.split('/').pop() + ']' : ''}`);
}
