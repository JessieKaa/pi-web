import fs from 'node:fs';
const t0 = Date.now();
const snap = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const meta = snap.snapshot.meta;
const NF = meta.node_fields.length;
const nodeTypes = meta.node_types[0];
const iType = meta.node_fields.indexOf('type');
const iName = meta.node_fields.indexOf('name');
const iSize = meta.node_fields.indexOf('self_size');
const strings = snap.strings;
const nodes = snap.nodes;
const nodeCount = snap.snapshot.node_count;
const edgeCount = snap.snapshot.edge_count;

let totalSize = 0;
const sizeByType = new Map();
const countByType = new Map();
const sizeByName = new Map();
const countByName = new Map();

for (let n = 0; n < nodeCount; n++) {
  const base = n * NF;
  const type = nodeTypes[nodes[base + iType]];
  const nameIdx = nodes[base + iName];
  const name = strings[nameIdx] ?? '(unknown)';
  const size = nodes[base + iSize];
  totalSize += size;
  sizeByType.set(type, (sizeByType.get(type) || 0) + size);
  countByType.set(type, (countByType.get(type) || 0) + 1);
  const key = `${name} [${type}]`;
  sizeByName.set(key, (sizeByName.get(key) || 0) + size);
  countByName.set(key, (countByName.get(key) || 0) + 1);
}

const mb = (b) => +(b / 1048576).toFixed(2);
console.log('=== Heap snapshot totals ===');
console.log('nodes:', nodeCount.toLocaleString(), '| edges:', edgeCount.toLocaleString());
console.log('total shallow size:', mb(totalSize), 'MB');

console.log('\n=== Shallow size by node type ===');
for (const [t, s] of [...sizeByType.entries()].sort((a, b) => b[1] - a[1]))
  console.log(`${String(mb(s)).padStart(9)} MB  ${String(countByType.get(t)).padStart(9)}  ${t}`);

console.log('\n=== Top 30 constructors by shallow size ===');
for (const [k, s] of [...sizeByName.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30))
  console.log(`${String(mb(s)).padStart(9)} MB  x${String(countByName.get(k)).padStart(8)}  ${k}`);

console.log('\n=== Top 30 constructors by object count ===');
for (const [k, c] of [...countByName.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30))
  console.log(`x${String(c).padStart(9)}  ${String(mb(sizeByName.get(k))).padStart(8)} MB  ${k}`);
console.log('\nelapsed ms:', Date.now() - t0);
