// Validates docs/architecture/data.js: ids are unique, edges and flow steps point at things
// that exist, and nodes sit inside their zone. Referenced files that do not exist yet are
// listed but do not fail the check, because the map describes the complete system.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const sandbox = { window: {} };
vm.runInNewContext(readFileSync(join(here, 'data.js'), 'utf8'), sandbox, { filename: 'data.js' });
const { zones, nodes, edges, flows } = sandbox.window.ARCH;

const errors = [];
const unique = (list, kind) => {
  const seen = new Set();
  for (const { id } of list) {
    if (seen.has(id)) errors.push(`duplicate ${kind} id "${id}"`);
    seen.add(id);
  }
  return seen;
};
const zoneIds = unique(zones, 'zone');
const nodeIds = unique(nodes, 'node');
const edgeIds = unique(edges, 'edge');
unique(flows, 'flow');

const zoneById = Object.fromEntries(zones.map((z) => [z.id, z]));
for (const n of nodes) {
  if (!n.label || !n.notes?.length) errors.push(`node "${n.id}" needs a label and notes`);
  if (n.zone && !zoneIds.has(n.zone)) errors.push(`node "${n.id}" has unknown zone "${n.zone}"`);
  const z = zoneById[n.zone];
  const w = n.w ?? 150;
  const h = n.h ?? 56;
  if (
    z &&
    (n.x - w / 2 < z.x || n.x + w / 2 > z.x + z.w || n.y - h / 2 < z.y || n.y + h / 2 > z.y + z.h)
  ) {
    errors.push(`node "${n.id}" sticks out of zone "${z.id}"`);
  }
}
for (const e of edges) {
  for (const end of [e.from, e.to]) {
    if (!nodeIds.has(end)) errors.push(`edge "${e.id}" points at unknown node "${end}"`);
  }
}
for (const f of flows) {
  if (!f.steps?.length) errors.push(`flow "${f.id}" has no steps`);
  f.steps?.forEach((s, i) => {
    const where = `flow "${f.id}" step ${i + 1}`;
    if (!s.note) errors.push(`${where} has no note`);
    if (s.edge && !edgeIds.has(s.edge)) errors.push(`${where} uses unknown edge "${s.edge}"`);
    if (s.node && !nodeIds.has(s.node)) errors.push(`${where} uses unknown node "${s.node}"`);
    if (!s.edge && !s.node) errors.push(`${where} needs an edge or a node`);
  });
}

// ---- Database tab: must describe exactly the tables and columns in schema.ts ----
const { db } = sandbox.window.ARCH;
const schemaSrc = readFileSync(join(root, 'packages/db/src/schema.ts'), 'utf8');
// Split the schema into one chunk per pgTable(...) call and collect its column names
const schema = {};
for (const chunk of schemaSrc.split(/pgTable\(\s*/).slice(1)) {
  const name = chunk.match(/^'([a-z_]+)'/)[1];
  const body = chunk.split(/\n\);?\n/)[0];
  // Column definitions look like `jobsUsed: integer('jobs_used')`
  const cols = [...body.matchAll(/^\s*\w+:\s*\w+\('([a-z_]+)'/gm)].map(([, col]) => col);
  if (/\bcreatedAt\(\)/.test(body)) cols.push('created_at');
  if (/\bupdatedAt\(\)/.test(body)) cols.push('updated_at');
  schema[name] = new Set(cols);
}
const groupIds = new Set(db.groups.map((g) => g.id));
const docTables = Object.fromEntries(db.tables.map((t) => [t.id, t]));
unique(db.tables, 'table');
for (const name of Object.keys(schema)) {
  if (!docTables[name]) errors.push(`schema table "${name}" is missing from the database tab`);
}
for (const t of db.tables) {
  if (!groupIds.has(t.group)) errors.push(`table "${t.id}" has unknown group "${t.group}"`);
  const real = schema[t.id];
  if (!real) {
    errors.push(`table "${t.id}" does not exist in schema.ts`);
    continue;
  }
  const documented = new Set(t.columns.map((c) => c.name));
  for (const c of documented) {
    if (!real.has(c)) errors.push(`column "${t.id}.${c}" does not exist in schema.ts`);
  }
  for (const c of real) {
    if (!documented.has(c)) errors.push(`column "${t.id}.${c}" is missing from the database tab`);
  }
}
const hasColumn = (ref) => {
  const [tid, col] = ref.split('.');
  return docTables[tid]?.columns.some((c) => c.name === col);
};
for (const r of db.relations) {
  for (const ref of [r.from, r.to]) {
    if (!hasColumn(ref)) errors.push(`relation ${r.from} -> ${r.to}: unknown column "${ref}"`);
  }
}

// ---- Failures / cost / cache tabs: required fields, and their file references ----
const { reliability, costGuard, caching } = sandbox.window.ARCH;
const need = (obj, keys, where) => {
  for (const k of keys) {
    const v = obj?.[k];
    if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) {
      errors.push(`${where} is missing "${k}"`);
    }
  }
};
reliability.lanes.forEach((l, i) =>
  need(l, ['label', 'examples', 'steps', 'outcome'], `reliability lane ${i + 1}`),
);
reliability.guarantees.forEach((g, i) => need(g, ['title', 'how'], `guarantee ${i + 1}`));
costGuard.layers.forEach((l, i) =>
  need(l, ['name', 'rule', 'where', 'response', 'blocks'], `cost layer ${i + 1}`),
);
caching.layers.forEach((l, i) =>
  need(l, ['name', 'match', 'store', 'saves', 'notFor'], `cache layer ${i + 1}`),
);

const referenced = [
  ...nodes.flatMap((n) => n.files ?? []),
  ...reliability.lanes.flatMap((l) => l.files ?? []),
  ...(reliability.finish.files ?? []),
  ...reliability.guarantees.map((g) => g.file).filter(Boolean),
  ...costGuard.layers.flatMap((l) => l.files ?? []),
  ...caching.layers.flatMap((l) => l.files ?? []),
  ...(sandbox.window.ARCH.scoring?.files ?? []),
];
const pending = [...new Set(referenced)].filter((p) => !existsSync(join(root, p)));

if (pending.length) {
  console.log(`Files referenced but not written yet (${pending.length}):`);
  for (const p of pending) console.log(`  ${p}`);
}
if (errors.length) {
  console.error(`\narchitecture data has ${errors.length} problem(s):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(
  `architecture data OK: ${nodes.length} nodes, ${edges.length} edges, ${flows.length} flows, ${db.tables.length} tables (match schema.ts)`,
);
