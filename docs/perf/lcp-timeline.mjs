import zlib from 'node:zlib';
import fs from 'node:fs';
const evs = JSON.parse(zlib.gunzipSync(fs.readFileSync('/tmp/pi-trace-load.json.gz')).toString('utf8')).traceEvents || [];
const t0 = Math.min(...evs.filter((e) => e.name === 'navigationStart').map((e) => e.ts));
const R = (ts) => `${((ts - t0) / 1000).toFixed(1)}`;

const rows = [];
for (const e of evs) {
  if (e.ph === 'X' && typeof e.dur === 'number') {
    if (/v8\.evaluateModule|v8\.compileModule/.test(e.name) && e.dur > 3000) rows.push([e.ts, `${e.name} ${(e.dur/1000).toFixed(1)}ms ${e.args?.data?.url ? String(e.args.data.url).split('/').pop() : ''}`]);
    if (e.args?.data?.functionName === 'ne' && e.dur > 20000) rows.push([e.ts, `FunctionCall ne ${(e.dur/1000).toFixed(1)}ms`]);
    if (/^RunTask$/.test(e.name) && e.dur > 30000) rows.push([e.ts, `RunTask ${(e.dur/1000).toFixed(1)}ms`]);
    if (/^Layout$/.test(e.name) && e.dur > 5000) rows.push([e.ts, `Layout ${(e.dur/1000).toFixed(1)}ms dirty=${e.args?.beginData?.dirtyObjects ?? '?'}`]);
  }
  if (/largestContentfulPaint::Candidate$/.test(e.name) || /LargestContentfulPaintCandidate/.test(e.name)) {
    rows.push([e.ts, `LCP candidate size=${e.args?.data?.size ?? e.args?.size ?? '?'} node=${e.args?.data?.nodeId ?? '?'}`]);
  }
  if (/^firstContentfulPaint|^firstPaint$|FCP/.test(e.name) && e.ph === 'I') rows.push([e.ts, e.name]);
}
rows.sort((a, b) => a[0] - b[0]);
console.log('=== 相对 navigationStart 的统一时间轴 ===');
for (const [ts, label] of rows) console.log(`nav+${R(ts).padStart(7)}ms  ${label}`);
