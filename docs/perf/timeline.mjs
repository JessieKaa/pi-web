import zlib from 'node:zlib';
import fs from 'node:fs';
const evs = JSON.parse(zlib.gunzipSync(fs.readFileSync(process.argv[2])).toString('utf8')).traceEvents || [];
const rendererPid = (evs.find((e) => e.name === 'thread_name' && e.args.name === 'CrRendererMain') || {}).pid;
const chunks = evs.filter((e) => e.name === 'ProfileChunk' && e.pid === rendererPid).sort((a, b) => a.ts - b.ts);
const nodes = new Map();
const timeline = [];
let t = chunks.length ? chunks[0].ts : 0;
const t0 = t;
for (const c of chunks) {
  const d = c.args?.data || {}; const cp = d.cpuProfile || {};
  for (const n of cp.nodes || []) nodes.set(n.id, n);
  const s = cp.samples || []; const td = d.timeDeltas || [];
  // chunk ts is start; advance per sample
  let local = c.ts;
  for (let i = 0; i < s.length; i++) {
    const dt = td[i] ?? 0;
    const n = nodes.get(s[i]);
    const fname = n?.callFrame?.functionName || '';
    const busy = fname && !fname.startsWith('(idle)') ? dt : 0;
    const sec = Math.floor((local - t0) / 1e6);
    if (!timeline[sec]) timeline[sec] = { busy: 0, idle: 0, fetch: 0 };
    timeline[sec].busy += busy / 1000;
    timeline[sec].idle += dt / 1000;
    local += dt;
  }
}
console.log('sec | busy ms | idle ms | busy%');
timeline.forEach((s, i) => {
  if (!s) return;
  const total = s.busy + s.idle;
  console.log(String(i).padStart(3), '|', s.busy.toFixed(1).padStart(7), '|', s.idle.toFixed(1).padStart(7), '|', (s.busy / total * 100).toFixed(1).padStart(5) + '%');
});
