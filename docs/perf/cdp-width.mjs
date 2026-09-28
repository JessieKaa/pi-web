const BASE='http://127.0.0.1:9223';
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const targets=await (await fetch(`${BASE}/json/list`)).json();
const page=targets.find(t=>t.type==='page');
const ws=new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r=>{ws.onopen=r});
let id=0;const pending=new Map();const reqs=[];
ws.onmessage=(ev)=>{const m=JSON.parse(ev.data);
  if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);if(m.error)p.rej(new Error(m.error.message));else p.res(m.result);}
  else if(m.method==='Network.requestWillBeSent')reqs.push(m.params.request.url);};
const send=(method,params={})=>new Promise((res,rej)=>{const i=++id;pending.set(i,{res,rej});ws.send(JSON.stringify({id:i,method,params}));});
await send('Page.enable');await send('Runtime.enable');await send('Network.enable');

for (const [label,width] of [['1000px',1000],['1600px',1600]]) {
  await send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
  reqs.length=0;
  await send('Page.navigate',{url:'http://127.0.0.1:30141/?session=019fa835-feb9-7c3e-8159-a4c4f1e5086b'});
  await sleep(12000);
  const env=await send('Runtime.evaluate',{expression:`JSON.stringify({innerWidth:innerWidth,wide:matchMedia('(min-width: 1280px)').matches,rootId:!!document.querySelector('[data-subagent-return-to-root]'),panel:!!document.querySelector('[data-subagent-card]')})`,returnByValue:true});
  const polls=reqs.filter(u=>/\/subagents/.test(u)).length;
  const sessList=reqs.filter(u=>/\/api\/sessions(\?|$)/.test(u)).length;
  console.log(`${label}: innerWidth/wide=${env.result.value}  subagentPolls(12s)=${polls}  /api/sessions=${sessList}`);
}
ws.close();
