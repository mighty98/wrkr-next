// How a contract's types compare with the types an explore run found by
// search, field by field (no browser):
//   node engine/contract/agree.mjs <contract.json> <states.json> [--list]
// For each field the run typed: what the contract says (by which rule) and
// whether the two agree. Fields the run typed without evidence ("none") are
// counted apart: the search learned nothing about them.
import { readFileSync } from 'node:fs';
import { Contract } from './contract.mjs';

const [cPath, sPath] = process.argv.slice(2);
const contract = new Contract(JSON.parse(readFileSync(cPath, 'utf8')));
const run = JSON.parse(readFileSync(sPath, 'utf8'));
const list = process.argv.includes('--list');

// Engine types the contract's types correspond to.
const SAME = { number: ['number'], boolean: ['boolean'], date: ['date'], list: ['list'], object: ['object'], text: ['text'], string: ['text', 'image', 'link', 'segment'] };
const rows = [];
for (const [key, t] of Object.entries(run.types)) {
  const [endpoint, path] = key.split('|');
  if (endpoint.startsWith('storage:') || endpoint.startsWith('decoded:') || endpoint.includes(' [')) continue;
  const parent = path.includes('.') ? path.slice(0, path.lastIndexOf('.')) : path.endsWith('[]') ? path : '';
  const siblings = Object.keys(run.types).filter((k) => k.startsWith(`${endpoint}|${parent ? `${parent}.` : ''}`)).map((k) => k.split('|')[1].slice(parent ? parent.length + 1 : 0)).filter((p) => p && !/[.[]/.test(p));
  const c = contract.field(endpoint, path, siblings);
  const rule = c ? (/declared response/.test(c.evidence) ? 'endpoint' : /declared in/.test(c.evidence) ? 'siblings' : 'usage') : null;
  const agree = c ? (SAME[c.type] ?? [c.type]).includes(t.type) : null;
  rows.push({ key, search: t.type, searchEvidence: t.evidence, contract: c?.type ?? null, rule, agree, contractEvidence: c?.evidence });
}
const evidenced = rows.filter((r) => r.searchEvidence !== 'none');
const count = (rs, f) => rs.filter(f).length;
console.log(`fields the run typed (API payloads): ${rows.length}; with evidence: ${evidenced.length}`);
console.log(`contract types: ${count(rows, (r) => r.contract)} of ${rows.length} (endpoint ${count(rows, (r) => r.rule === 'endpoint')}, siblings ${count(rows, (r) => r.rule === 'siblings')}, usage ${count(rows, (r) => r.rule === 'usage')})`);
console.log(`agree with search where search had evidence: ${count(evidenced, (r) => r.agree)} of ${count(evidenced, (r) => r.contract)}`);
const dis = evidenced.filter((r) => r.contract && !r.agree);
console.log(`disagree: ${dis.length}`);
for (const r of (list ? rows : dis).slice(0, list ? 400 : 60)) console.log(`  ${r.agree === false ? 'X' : r.agree ? '=' : '?'} ${r.key}: search ${r.search} (${r.searchEvidence.slice(0, 50)}) | contract ${r.contract ?? '-'} (${(r.contractEvidence ?? '').slice(0, 90)})`);
console.log(`contract asked ${contract.asked}, answered ${JSON.stringify(contract.answered)}`);
