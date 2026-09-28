const PORT = 9223, BASE = `http://127.0.0.1:${PORT}`;
const SESSION = process.env.SESSION_ID;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const targets = await (await fetch(`${BASE}/json/list`)).json();
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res) => { ws.onopen = res; });
let id = 0; const pending = new Map(); const reqs = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p.rej(new Error(m.error.message));
    else p.res(m.result);
  }
  else if (m.method === 'Network.requestWillBeSent') reqs.push(m.params.request.url);
};
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });

await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
reqs.length = 0;
await send('Page.navigate', { url: `http://127.0.0.1:30141/?session=${SESSION}` });
await sleep(8000);
const duringLoad = [...reqs];
reqs.length = 0;
// aggressive real paging
for (let i = 0; i < 25; i++) {
  await send('Runtime.evaluate', { expression: `(() => {
    const conv = document.querySelector('#conversation') || document.body;
    const all = [conv, ...conv.querySelectorAll('*')];
    const s = all.find((el) => el.scrollHeight > el.clientHeight + 40) || conv;
    s.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
    s.scrollTop = 0;
    s.dispatchEvent(new Event('scroll', { bubbles: true }));
    return { h: s.scrollHeight, top: s.scrollTop };
  })()`, returnByValue: true });
  await sleep(500);
}
await sleep(1000);
const duringPage = [...reqs];

const tally = (list) => {
  const t = {};
  for (const u of list) { const k = u.replace('http://127.0.0.1:30141', '').split('&limit=')[0].split('?')[0]; t[k] = (t[k] || 0) + 1; }
  return Object.entries(t).sort((a, b) => b[1] - a[1]);
};
console.log('=== 加载阶段（8s）请求 ==='); for (const [k, v] of tally(duringLoad)) console.log(String(v).padStart(3), k);
console.log('\n=== 翻页阶段（25 步）请求 ==='); for (const [k, v] of tally(duringPage)) console.log(String(v).padStart(3), k);
console.log('\n=== 带游标的 sessions 详情请求 ===');
for (const u of [...duringLoad, ...duringPage].filter((u) => /\/api\/sessions\/[^/]+(\?|$)/.test(u) && !/\/state$/.test(u))) console.log('  ', u.replace('http://127.0.0.1:30141', ''));
ws.close();
