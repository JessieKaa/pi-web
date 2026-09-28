// Clean re-measurement over raw CDP (no chrome-devtools-mcp screencast).
// Goals:
//   E1  verify Screenshot events are 0 without Page.startScreencast
//   E2  drive real paging via WheelEvent intent + scrollTop (S1 fix)
//   E3  precise renderer main-thread busy via Profiler (not trace-chunk reconstruction)
//   E4  full-scope busy per process/thread via Tracing
import fs from 'node:fs';

const PORT = process.env.CDP_PORT || 9223;
const BASE = `http://127.0.0.1:${PORT}`;
const SESSION = process.env.SESSION_ID;
const RUNS = Number(process.env.RUNS || 3);
const SETTLE_MS = Number(process.env.SETTLE_MS || 6000);
const PAGE_STEP_MS = Number(process.env.PAGE_STEP_MS || 600);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listTargets() {
  const res = await fetch(`${BASE}/json/list`);
  return res.json();
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = []; this.onEvent = null; }
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
    const c = new CDP(ws);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && c.pending.has(m.id)) {
        const { resolve, reject } = c.pending.get(m.id);
        c.pending.delete(m.id);
        if (m.error) reject(new Error(`${m.error.message} (${JSON.stringify(m.error.data ?? '')})`));
        else resolve(m.result);
      } else if (m.method) {
        c.events.push(m);
        if (c.onEvent) c.onEvent(m);
      }
    };
    return c;
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(fn, args = [], awaitPromise = true) {
    const expr = `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})`;
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise, returnByValue: true, allowUnsafeEvalBlockedByCSP: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
    return r.result.value;
  }
}

function summarizeProfile(profile) {
  const frameOf = (id) => profile.nodes.find((n) => n.id === id)?.callFrame ?? null;
  let total = 0, idle = 0, gc = 0, program = 0;
  const byFn = new Map();
  const byFile = new Map();
  for (let i = 0; i < profile.samples.length; i++) {
    const dt = profile.timeDeltas[i] ?? 0;
    const f = frameOf(profile.samples[i]);
    total += dt;
    if (!f) continue;
    const name = f.functionName || '(anonymous)';
    const file = f.url ? f.url.split('/').pop() : '(vm)';
    if (name === '(idle)') { idle += dt; continue; }
    if (name === '(garbage collector)') gc += dt;
    if (name === '(program)') program += dt;
    byFn.set(`${name} [${file}]`, (byFn.get(`${name} [${file}]`) || 0) + dt);
    byFile.set(file, (byFile.get(file) || 0) + dt);
  }
  const busy = total - idle;
  const ms = (us) => +(us / 1000).toFixed(1);
  return {
    wallMs: ms(total), busyMs: ms(busy), utilPct: +((busy / total) * 100).toFixed(1),
    gcMs: ms(gc), programMs: ms(program), scriptingMs: ms(busy - gc - program),
    topFn: [...byFn].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${ms(v)}ms  ${k}`),
    topFile: [...byFile].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${ms(v)}ms  ${k}`),
  };
}

async function pagingScenario(cdp) {
  const info = await cdp.evaluate(() => {
    const conv = document.querySelector('#conversation') || document.body;
    const all = [conv, ...conv.querySelectorAll('*')];
    const scroller = all.find((el) => el.scrollHeight > el.clientHeight + 40) || conv;
    window.__piScroller = scroller;
    return { scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight };
  });

  const steps = [];
  let stable = 0, last = info.scrollHeight;
  for (let i = 0; i < 30 && stable < 3; i++) {
    const r = await cdp.evaluate((stepMs) => {
      const s = window.__piScroller;
      // A real gesture intent: the app's handler has no isTrusted check.
      s.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
      s.scrollTop = 0;
      s.dispatchEvent(new Event('scroll', { bubbles: true }));
      return new Promise((res) => setTimeout(() => res({ scrollHeight: s.scrollHeight, scrollTop: s.scrollTop }), stepMs));
    }, [PAGE_STEP_MS]);
    if (r.scrollHeight === last) stable++; else stable = 0;
    last = r.scrollHeight;
    steps.push(r);
  }
  return { start: info, end: { scrollHeight: last }, steps: steps.length };
}

async function main() {
  const targets = await listTargets();
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target');
  const cdp = await CDP.connect(page.webSocketDebuggerUrl);

  const requests = [];
  cdp.onEvent = (m) => {
    if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
  };

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  await cdp.send('Performance.enable');
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 200 });

  const url = `${process.env.APP_URL || 'http://127.0.0.1:30141/'}?session=${SESSION}`;
  const out = { url, runs: [] };
  const shotCounts = [];
  const scope = [];

  for (let run = 0; run < RUNS; run++) {
    requests.length = 0;
    await cdp.send('Page.navigate', { url });
    await sleep(SETTLE_MS);
    const requestsAfterLoad = requests.length;

    // --- Tracing on for this run: scope + screenshot assertion ---
    const tr = [];
    const trListener = (m) => {
      if (m.method === 'Tracing.dataCollected') tr.push(...m.params.value);
    };
    const prev = cdp.onEvent;
    cdp.onEvent = (m) => { prev(m); trListener(m); };
    await cdp.send('Tracing.start', {
      categories: 'devtools.timeline,blink.user_timing,v8,disabled-by-default-v8.cpu_profiler,renderer.scheduler',
      transferMode: 'ReportEvents',
    });

    await cdp.send('Profiler.start');
    const paging = await pagingScenario(cdp);
    const { profile } = await cdp.send('Profiler.stop');
    const metrics = (await cdp.send('Performance.getMetrics')).metrics;
    const mget = (n) => metrics.find((x) => x.name === n)?.value ?? null;

    const doneTr = new Promise((res) => {
      const h = (m) => { if (m.method === 'Tracing.tracingComplete') { cdp.onEvent = prev; res(); } };
      const p2 = cdp.onEvent;
      cdp.onEvent = (m) => { p2(m); h(m); };
    });
    await cdp.send('Tracing.end');
    await doneTr;

    const shots = tr.filter((e) => e.name === 'Screenshot').length;
    shotCounts.push(shots);

    // per-process/thread busy
    const byPid = new Map();
    const tname = new Map();
    for (const e of tr) if (e.name === 'thread_name') tname.set(`${e.pid}:${e.tid}`, e.args.name);
    for (const e of tr) {
      if (e.ph !== 'X' || typeof e.dur !== 'number') continue;
      const k = `${e.pid}:${tname.get(`${e.pid}:${e.tid}`) || e.tid}`;
      byPid.set(k, (byPid.get(k) || 0) + e.dur);
    }
    const scopeTop = [...byPid].sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([k, v]) => `${(v / 1000).toFixed(1)}ms  ${k}`);

    const contextReqs = requests.filter((u) => /\/context/.test(u)).length;
    const subagentReqs = requests.filter((u) => /\/subagents/.test(u)).length;
    const sessionsReqs = requests.filter((u) => /\/api\/sessions(\?|$)/.test(u)).length;

    out.runs.push({
      run,
      requestsAfterLoad,
      contextReqs,
      subagentReqs,
      sessionsReqs,
      paging,
      profile: summarizeProfile(profile),
      perfMetrics: {
        TaskDurationMs: +(mget('TaskDuration') * 1000).toFixed(1),
        ScriptDurationMs: +(mget('ScriptDuration') * 1000).toFixed(1),
        LayoutDurationMs: +(mget('LayoutDuration') * 1000).toFixed(1),
        RecalcStyleDurationMs: +(mget('RecalcStyleDuration') * 1000).toFixed(1),
        JSHeapUsedMB: +(mget('JSHeapUsedSize') / 1048576).toFixed(1),
        Nodes: mget('Nodes'),
        Documents: mget('Documents'),
        Listeners: mget('JSEventListeners'),
      },
      traceEventCount: tr.length,
      screenshotEvents: shots,
      scopeTop,
    });
    scope.push(scopeTop);
  }

  out.screenshotTotals = shotCounts;
  console.log(JSON.stringify(out, null, 2));
  fs.writeFileSync('/tmp/remeasure-result.json', JSON.stringify(out, null, 2));

  // GC + heap check
  await cdp.send('HeapProfiler.enable');
  await cdp.send('HeapProfiler.collectGarbage');
  const after = (await cdp.send('Performance.getMetrics')).metrics;
  const heapAfterGc = after.find((x) => x.name === 'JSHeapUsedSize')?.value;
  console.log(`\nheapUsed after forced GC: ${(heapAfterGc / 1048576).toFixed(2)} MB`);
  cdp.ws.close();
}

main().catch((e) => { console.error('FAILED:', e); process.exit(1); });
