// S9 isolation experiment: does the wide-desktop subagent poll bootstrap a server
// AgentSession, and how much RSS does that cost vs the transcript itself?
//
// Phase OFF  viewport 1000px  -> isWideDesktop false -> no subagent polling
// Phase ON   viewport 1600px  -> isWideDesktop true  -> 1.5s polling, wrapper bootstrapped
//
// Same session files, same transcript requests in both phases.
import fs from 'node:fs';

const PORT = 9223, BASE = `http://127.0.0.1:${PORT}`;
const SERVER_PID = Number(process.env.SERVER_PID || 1355204);
const SETTLE_MS = Number(process.env.SETTLE_MS || 9000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const GROUPS = JSON.parse(fs.readFileSync('/tmp/groups.json','utf8'));

function serverRssMB() {
  const s = fs.readFileSync(`/proc/${SERVER_PID}/status`, 'utf8');
  return +(Number(/VmRSS:\s+(\d+)/.exec(s)[1]) / 1024).toFixed(1);
}
async function rssSamples(n = 7, gap = 350) {
  const out = [];
  for (let i = 0; i < n; i++) { out.push(serverRssMB()); await sleep(gap); }
  return out;
}
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.counts = {}; }
  static async connect(u) {
    const ws = new WebSocket(u);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
    const c = new CDP(ws);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && c.pending.has(m.id)) {
        const p = c.pending.get(m.id);
        c.pending.delete(m.id);
        if (m.error) p.rej(new Error(m.error.message));
        else p.res(m.result);
      }
      else if (m.method === 'Network.requestWillBeSent') {
        const u2 = m.params.request.url;
        const k = u2.replace('http://127.0.0.1:30141', '').split('?')[0];
        c.counts[k] = (c.counts[k] || 0) + 1;
      }
    };
    return c;
  }
  send(method, params = {}) { return new Promise((res, rej) => { const i = ++this.id; this.pending.set(i, { res, rej }); this.ws.send(JSON.stringify({ id: i, method, params })); }); }
}

async function main() {
  const targets = await (await fetch(`${BASE}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  const cdp = await CDP.connect(page.webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable'); await cdp.send('Network.enable');
  await cdp.send('Performance.enable'); await cdp.send('HeapProfiler.enable');

  const fileSizes = {};
  const result = { serverPid: SERVER_PID, phases: {} };

  async function phase(name, width) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false });
    cdp.counts = {};
    const baseline = median(await rssSamples(5));
    const rows = [];
    for (const id of GROUPS) {
      const t0 = Date.now();
      cdp.counts = {};
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:30141/?session=${id}` });
      await sleep(SETTLE_MS);
      const rss = median(await rssSamples(3));
      // force GC in the renderer, then read its heap (browser side, informational)
      await cdp.send('HeapProfiler.collectGarbage');
      const met = (await cdp.send('Performance.getMetrics')).metrics;
      const heapMB = +((met.find((x) => x.name === 'JSHeapUsedSize')?.value ?? 0) / 1048576).toFixed(1);
      rows.push({
        id,
        fileMB: fileSizes[id] ?? null,
        rssMB: rss,
        deltaFromBaseline: +(rss - baseline).toFixed(1),
        deltaThisSession: rows.length ? +(rss - rows[rows.length - 1].rssMB).toFixed(1) : +(rss - baseline).toFixed(1),
        subagentPolls: cdp.counts['/api/agent/' + id + '/subagents'] ?? 0,
        sessionList: cdp.counts['/api/sessions'] ?? 0,
        transcript: cdp.counts[`/api/sessions/${id}`] ?? 0,
        browserHeapMB: heapMB,
        ms: Date.now() - t0,
      });
    }
    result.phases[name] = { width, baselineRssMB: baseline, rows };
  }

  // session file sizes
  const sres = await fetch('http://127.0.0.1:30141/api/sessions');
  const sj = await sres.json();
  for (const s of sj.sessions) { try { fileSizes[s.id] = +(fs.statSync(s.path).size / 1048576).toFixed(2); } catch {} }

  result.groups = GROUPS.map((id) => ({ id, fileMB: fileSizes[id] }));
  result.totalFileMB = +GROUPS.reduce((s, id) => s + (fileSizes[id] ?? 0), 0).toFixed(2);

  await phase('OFF_1000px', 1000);
  await phase('ON_1600px', 1600);

  console.log(JSON.stringify(result, null, 2));
  fs.writeFileSync('/tmp/s9-result.json', JSON.stringify(result, null, 2));

  const off = result.phases.OFF_1000px, on = result.phases.ON_1600px;
  const offEnd = Math.min(...off.rows.map(r=>r.rssMB)), onEnd = Math.min(...on.rows.map(r=>r.rssMB));
  console.log('\n=== S9 A/B 汇总 ===');
  console.log(`会话总文件大小: ${result.totalFileMB} MB (${GROUPS.length} 个)`);
  console.log(`OFF  基线 ${off.baselineRssMB} MB -> 末次 ${offEnd} MB  (Δ ${(offEnd - off.baselineRssMB).toFixed(1)} MB)`);
  console.log(`ON   基线 ${on.baselineRssMB} MB -> 末次 ${onEnd} MB  (Δ ${(onEnd - on.baselineRssMB).toFixed(1)} MB)`);
  console.log(`轮询净增（ON - OFF）: ${((onEnd - on.baselineRssMB) - (offEnd - off.baselineRssMB)).toFixed(1)} MB`);
  console.log(`OFF 轮询次数合计: ${off.rows.reduce((s, r) => s + r.subagentPolls, 0)}`);
  console.log(`ON  轮询次数合计: ${on.rows.reduce((s, r) => s + r.subagentPolls, 0)}`);
  cdp.ws.close();
}
main().catch((e) => { console.error('FAILED:', e); process.exit(1); });
