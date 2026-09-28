import zlib from 'node:zlib';
import fs from 'node:fs';
const evs = JSON.parse(zlib.gunzipSync(fs.readFileSync(process.argv[2])).toString('utf8')).traceEvents || [];
const rendererPid = (evs.find((e) => e.name === 'thread_name' && e.args.name === 'CrRendererMain') || {}).pid;
const main = evs.filter((e) => e.pid === rendererPid && e.ph === 'X' && typeof e.dur === 'number');

// EvaluateModule tasks and their script URLs
const ev = main.filter((e) => /evaluateModule|EvaluateScript|parseOnBackground|compile/i.test(e.name)).sort((a,b)=>b.dur-a.dur).slice(0,10);
console.log('=== compile/eval events ===');
for (const e of ev) {
  const u = e.args?.data?.url || e.args?.url || e.args?.data?.scriptName || '';
  console.log(`${(e.dur/1000).toFixed(2).padStart(8)} ms  ${e.name.padEnd(28)} ${String(u).split('/').pop()}`);
}
// Find the biggest evaluateModule's full subtree by name
const biggest = main.filter((e) => /evaluateModule/i.test(e.name)).sort((a,b)=>b.dur-a.dur)[0];
if (biggest) {
  console.log(`\n=== subtree of biggest evaluateModule (${(biggest.dur/1000).toFixed(1)} ms) ===`);
  const inner = main.filter((f) => f.ts >= biggest.ts && f.ts + f.dur <= biggest.ts + biggest.dur && f.dur > 1000)
    .sort((a,b)=>b.dur-a.dur).slice(0,20);
  for (const f of inner) {
    const u = f.args?.data?.url || f.args?.url || '';
    console.log(`${(f.dur/1000).toFixed(2).padStart(8)} ms  ${f.name}${f.args?.data?.functionName ? ' :: ' + f.args.data.functionName : ''}${u ? ' [' + String(u).split('/').pop() + ']' : ''}`);
  }
}
// Chrome's own breakdown: UpdateCounters / GC / Layout / Paint totals in first 600ms
const t0 = Math.min(...main.map((e) => e.ts));
const window = main.filter((e) => e.ts - t0 < 600000);
const agg = {};
for (const e of window) {
  const k = /^(Layout|UpdateLayoutTree|Paint|PrePaint|ParseHTML|EvaluateScript|v8\.|FunctionCall|RunMicrotasks|TimerFire|EventDispatch|GC|MajorGC|MinorGC|RunTask|ScriptStreaming|compile)/.test(e.name) ? e.name.replace(/::.*/, '') : null;
  if (!k) continue;
  agg[k] = agg[k] || { n: 0, dur: 0 };
  agg[k].n++; agg[k].dur += e.dur;
}
console.log('\n=== main-thread event totals in first 600 ms after start ===');
for (const [k, v] of Object.entries(agg).sort((a,b)=>b[1].dur-a[1].dur).slice(0,16)) console.log(`${(v.dur/1000).toFixed(1).padStart(8)} ms  x${String(v.n).padStart(4)}  ${k}`);
