import fs from 'node:fs';
const snap = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const meta = snap.snapshot.meta;
const NF = meta.node_fields.length, EF = meta.edge_fields.length;
const nodeTypes = meta.node_types[0], edgeTypes = meta.edge_types[0];
const iType = meta.node_fields.indexOf('type'), iName = meta.node_fields.indexOf('name');
const iSize = meta.node_fields.indexOf('self_size'), iEdges = meta.node_fields.indexOf('edge_count');
const iId = meta.node_fields.indexOf('id');
const eType = meta.edge_fields.indexOf('type'), eName = meta.edge_fields.indexOf('name_or_index');
const eTo = meta.edge_fields.indexOf('to_node');
const strings = snap.strings, nodes = snap.nodes, edges = snap.edges;
const nodeCount = snap.snapshot.node_count;

const nameOf = (n) => strings[nodes[n * NF + iName]] ?? '?';
const typeOf = (n) => nodeTypes[nodes[n * NF + iType]];

// first-edge offset table
const firstEdge = new Int32Array(nodeCount + 1);
{
  let acc = 0;
  for (let n = 0; n < nodeCount; n++) { firstEdge[n] = acc; acc += nodes[n * NF + iEdges]; }
  firstEdge[nodeCount] = acc;
}
// reverse edges (retainers) built lazily for target set
function retainersOf(targets) {
  const set = new Set(targets);
  const res = new Map();
  for (let n = 0; n < nodeCount; n++) {
    const start = firstEdge[n], end = firstEdge[n + 1];
    for (let e = start; e < end; e++) {
      const to = edges[e * EF + eTo] / NF;
      if (set.has(to)) {
        if (!res.has(to)) res.set(to, []);
        const et = edgeTypes[edges[e * EF + eType]];
        const raw = edges[e * EF + eName];
        const en = (et === 'element' || et === 'hidden') ? `[${raw}]` : strings[raw];
        res.get(to).push(`${nameOf(n)} [${typeOf(n)}].${en}`);
      }
    }
  }
  return res;
}

// 1) _i instances: sample retainers and referents
const targetName = process.argv[3] || '_i';
const targets = [];
for (let n = 0; n < nodeCount; n++) if (nameOf(n) === targetName) targets.push(n);
console.log(`=== name "${targetName}" : ${targets.length} instances, self_size total ${(targets.reduce((s,n)=>s+nodes[n*NF+iSize],0)/1048576).toFixed(2)} MB ===`);
const sample = targets.slice(0, 6);
const sampleRetainers = retainersOf(sample);
for (const t of sample) {
  const start = firstEdge[t], end = firstEdge[t + 1];
  const out = [];
  for (let e = start; e < end && out.length < 8; e++) {
    const et = edgeTypes[edges[e * EF + eType]];
    const raw = edges[e * EF + eName];
    const to = edges[e * EF + eTo] / NF;
    const en = (et === 'element' || et === 'hidden') ? `[${raw}]` : strings[raw];
    out.push(`${en} -> ${nameOf(to)} [${typeOf(to)}]`);
  }
  console.log(`  node#${t} id=${nodes[t*NF+iId]} size=${nodes[t*NF+iSize]} edges=${end-start} :: ${out.join(' | ')}`);
  const ret = sampleRetainers.get(t) || [];
  console.log(`    retainers: ${ret.length ? ret.slice(0, 4).join('  ;  ') : '(root or unreferenced)'}`);
}

// 2) detached / DOM-ish retention
const DET = /Detached|detached/;
let detachedCount = 0, detachedSize = 0;
for (let n = 0; n < nodeCount; n++) if (DET.test(nameOf(n))) { detachedCount++; detachedSize += nodes[n*NF+iSize]; }
console.log(`\n=== nodes matching /Detached/: ${detachedCount}, shallow ${(detachedSize/1048576).toFixed(2)} MB ===`);

// 3) biggest single strings
const bigStrings = [];
for (let n = 0; n < nodeCount; n++) {
  if (typeOf(n) !== 'string' && typeOf(n) !== 'concatenated string' && typeOf(n) !== 'sliced string') continue;
  const s = nodes[n*NF+iSize];
  if (s > 20000) bigStrings.push([s, n]);
}
bigStrings.sort((a,b)=>b[0]-a[0]);
console.log(`\n=== strings > 20KB: ${bigStrings.length} ===`);
for (const [s, n] of bigStrings.slice(0, 12)) console.log(`${(s/1024).toFixed(1).padStart(9)} KB  ${(strings[nodes[n*NF+iName]]||'').slice(0,80).replace(/\n/g,'\\n')}`);

// 4) biggest single objects
const big = [];
for (let n = 0; n < nodeCount; n++) {
  const s = nodes[n * NF + iSize];
  if (s > 50000) big.push([s, n]);
}
big.sort((a,b)=>b[0]-a[0]);
console.log(`\n=== nodes with shallow size > 50KB: ${big.length} ===`);
for (const [s, n] of big.slice(0, 15)) console.log(`${(s/1048576).toFixed(2).padStart(7)} MB  ${nameOf(n)} [${typeOf(n)}]`);
