// A metadata-driven app, explored (a browser: run it under the heavy-job
// lock):
//   node --test engine/state/metadata-explore.test.mjs
// The app is built from its metadata, as Twenty's is: one GraphQL query
// defines the objects, another the views, which refer to an object by its
// id. The app checks what it is given as Twenty does (an object's id is a
// UUID, its createdAt a date: z.uuid(), z.iso.datetime()) and joins each
// view to its object; anything amiss is one AggregateError, logged, and an
// error page.
// Without a contract, no value the engine makes up is a UUID: the page
// throws, and what it threw is told with its inner errors. With the
// contract built from the app's code (the operations' generated result
// types and the schema types their __typename names, as graphql-codegen
// writes them), each id is the UUID every query refers to the object by,
// each date a date, and the views render.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// (graphql-codegen's output: the schema's types with their scalars, and
// each operation's result type with them inlined.)
const SCHEMA = `export type Maybe<T> = T | null;
export type Scalars = {
  ID: { input: string; output: string; }
  String: { input: string; output: string; }
  DateTime: { input: any; output: any; }
  UUID: { input: any; output: any; }
};
export type Object = { __typename?: 'Object'; id: Scalars['UUID']['output']; nameSingular: Scalars['String']['output']; labelPlural: Scalars['String']['output']; createdAt: Scalars['DateTime']['output']; };
export type View = { __typename?: 'View'; id: Scalars['UUID']['output']; name: Scalars['String']['output']; objectMetadataId: Scalars['UUID']['output']; };
`;
const OPERATIONS = `export type ObjectMetadataItemsQuery = { objects: Array<{ __typename: 'Object', id: string, nameSingular: string, labelPlural: string, createdAt: string }> };
export type FindManyViewsQuery = { views: Array<{ __typename: 'View', id: string, name: string, objectMetadataId: string }> };
`;
const APP = `const gql = async (operationName, query) => {
  const r = await fetch('/metadata', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationName, query }) });
  const j = await r.json();
  if (j.errors?.length) throw new Error(j.errors[0].message);
  return j.data;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
try {
  const [{ objects }, { views }] = await Promise.all([
    gql('ObjectMetadataItems', 'query ObjectMetadataItems { objects { __typename id nameSingular labelPlural createdAt } }'),
    gql('FindManyViews', 'query FindManyViews { views { __typename id name objectMetadataId } }'),
  ]);
  const problems = [];
  for (const o of objects) {
    if (!UUID.test(o.id)) problems.push(new TypeError('object id is not a UUID: ' + o.id));
    if (Number.isNaN(Date.parse(o.createdAt))) problems.push(new RangeError('object createdAt is not a date: ' + o.createdAt));
  }
  const byId = new Map(objects.map((o) => [o.id, o]));
  for (const v of views) if (!byId.has(v.objectMetadataId)) problems.push(new ReferenceError('view refers to no object: ' + v.objectMetadataId));
  if (problems.length) throw new AggregateError(problems, 'metadata invalid');
  document.body.innerHTML = '<main><h1>Views</h1><ul>' + views.map((v) => '<li>' + v.name + ' of ' + byId.get(v.objectMetadataId).labelPlural + '</li>').join('') + '</ul></main>';
} catch (e) {
  console.error(e);
  document.body.innerHTML = '<main><h1>Sorry, something went wrong</h1></main>';
}`;

async function run(contract) {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    // (The real server is never there: every query is the engine's.)
    if (path === '/metadata') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>m</title></head><body><script type="module" src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-metadata-'));
  const { explore } = await import('./explore.js');
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: () => {}, contract });
    return JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
  } finally {
    server.close();
    if (process.env.KEEP) console.log(`  kept ${out}`); else rmSync(out, { recursive: true, force: true });
  }
}

const { buildContract, Contract } = await import('../contract/contract.mjs');
const repo = mkdtempSync(join(tmpdir(), 'wrkr-metadata-repo-'));
mkdirSync(join(repo, 'src/generated'), { recursive: true });
writeFileSync(join(repo, 'src/generated/schema.ts'), SCHEMA);
writeFileSync(join(repo, 'src/generated/graphql.ts'), OPERATIONS);
writeFileSync(join(repo, 'src/app.js'), APP);
const contract = new Contract(await buildContract({ repo }));
rmSync(repo, { recursive: true, force: true });

// (What the page threw: a base that threw is not kept, but told.)
const thrown = (r) => [...new Set([...r.states.flatMap((s) => s.threw ?? []), ...(r.basesThrew ?? []).flatMap((b) => b.thrown)])];
const show = (label, r) => { if (process.env.SHOW) for (const s of r.states) console.log(`  ${label}: ${s.variant ?? 'base'} | ${(s.text ?? '').slice(0, 80)} ${s.threw?.join(' ') ?? ''}`); for (const b of r.basesThrew ?? []) console.log(`  ${label}: base threw ${b.thrown.join(' ')}`); };

test('without a contract: no id is a UUID; what the page threw is told with its inner errors', async () => {
  const r = await run(null);
  show('without', r);
  assert.ok(r.states.every((s) => !/ of /.test(s.text ?? '')), 'no view renders');
  assert.ok(thrown(r).some((e) => /AggregateError: metadata invalid \[.*object id is not a UUID/.test(e)), `the AggregateError told with its inner errors: ${thrown(r).join(' | ')}`);
});

test('with the contract: ids are the UUID every query refers to, dates dates; the views render', async () => {
  const r = await run(contract);
  show('with', r);
  assert.deepEqual((r.basesThrew ?? []).flatMap((b) => b.thrown), [], 'the base page throws nothing');
  const base = r.states.find((s) => !s.variant);
  assert.match(base?.text ?? '', /Views[\s\S]* of /, 'the base state shows a view joined to its object');
  assert.deepEqual(base.errors ?? [], [], 'the base state throws nothing');
  // (Many objects, many views: each object its own id, each view still naming one the list holds.)
  for (const s of r.states.filter((s) => / x\d+$/.test(s.variant ?? ''))) assert.ok(!(s.threw ?? []).some((e) => /metadata invalid/.test(e)), `${s.variant}: ${s.threw}`);
});
