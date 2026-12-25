// Local memory for delta runs, in <project>/.wrkr/ (or --store):
//   registry.json  every fingerprint ever seen, its status and history
//   ledger.jsonl   one line per run, hash-chained (each line carries the hash
//                  of the previous one), so editing or dropping a past run
//                  breaks verification
//
// Delta, per fingerprint:
//   new         never seen before
//   persisting  open in the registry and seen again
//   regressed   not seen by an earlier run that looked, and seen again
//   notSeen     open, not seen, and a page it was seen on was scanned again
//               without check errors, and its check left nothing out there (so its absence is a measurement). Two scans
//               do not tell why: repaired, or something that comes and goes. That it was
//               repaired only wrkr fix can say, which knows what was changed.
//               (Older stores call it fixed.)
//   unverified  open, not seen, but none of its pages was re-checked cleanly
//               (page not scanned this run, or a check errored there)
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha, FINGERPRINT_SCHEME } from './findings.js';

/**
 * Did the checks run on this page (of a report)? An error of a check that names its rules (it got to nothing it had to try,
 * engine/render-checks.js tally) speaks for those alone.
 */
export const ran = (page, rule = null) => page.status === 'ok' && page.checkErrors.every((e) => e.rules && !(rule && e.rules.includes(rule)));
/** And did the check of this rule leave nothing out? Only then is a finding that is not there one that is gone. */
export const wholly = (page, rule) => ran(page, rule) && !page.tried?.some((t) => t.rules.includes(rule));

const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
    : JSON.stringify(v));
const GENESIS = '0'.repeat(64);

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.registryFile = join(dir, 'registry.json');
    this.ledgerFile = join(dir, 'ledger.jsonl');
  }

  // With `findings`, a registry written under an older fingerprint scheme is
  // re-keyed to the current one: each current finding takes over the entries
  // recorded under its legacy fingerprints (merged if several). Entries no
  // current finding claims keep their old key and are classified as before.
  registry(findings = null) {
    if (!existsSync(this.registryFile)) return { schema: 'wrkr-registry/1', fingerprints: FINGERPRINT_SCHEME, findings: {} };
    const reg = JSON.parse(readFileSync(this.registryFile, 'utf8'));
    if (reg.fingerprints === FINGERPRINT_SCHEME || !findings) return reg;
    for (const f of findings) {
      for (const old of f.legacy ?? []) {
        const r = reg.findings[old];
        if (!r || old === f.fingerprint) continue;
        delete reg.findings[old];
        const m = reg.findings[f.fingerprint];
        if (!m) { reg.findings[f.fingerprint] = r; continue; }
        if (r.status === 'open') m.status = 'open';
        for (const p of r.pages) if (!m.pages.includes(p)) m.pages.push(p);
        m.history = [...r.history, ...m.history];
      }
    }
    reg.fingerprints = FINGERPRINT_SCHEME;
    return reg;
  }

  ledger() {
    if (!existsSync(this.ledgerFile)) return [];
    return readFileSync(this.ledgerFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }

  // Recompute every hash and link. Returns { ok, entries, problems }.
  verify() {
    const entries = this.ledger();
    const problems = [];
    let prev = GENESIS;
    entries.forEach((e, i) => {
      const { hash, ...body } = e;
      if (body.prev !== prev) problems.push(`entry ${i + 1} (${e.runId}): prev ${body.prev?.slice(0, 12)} does not match previous hash ${prev.slice(0, 12)}`);
      if (body.seq !== i + 1) problems.push(`entry ${i + 1} (${e.runId}): seq ${body.seq}, expected ${i + 1}`);
      const want = sha(canonical(body));
      if (hash !== want) problems.push(`entry ${i + 1} (${e.runId}): content hash mismatch (recorded ${hash?.slice(0, 12)}, computed ${want.slice(0, 12)})`);
      prev = hash;
    });
    return { ok: problems.length === 0, entries: entries.length, head: prev, problems };
  }

  // Classify this run's findings against the registry; returns the delta
  // without writing anything.
  delta(findings, cleanPages) {
    const reg = this.registry(findings);
    const current = new Set(findings.map((f) => f.fingerprint));
    const status = {};
    for (const f of findings) {
      const prev = reg.findings[f.fingerprint];
      status[f.fingerprint] = !prev ? 'new' : prev.status !== 'open' ? 'regressed' : 'persisting';
    }
    const notSeen = [], unverified = [];
    for (const [fp, r] of Object.entries(reg.findings)) {
      if (r.status !== 'open' || current.has(fp)) continue;
      const item = { fingerprint: fp, rule: r.rule, sc: r.sc, kind: r.kind, locator: r.locator, pages: r.pages };
      (r.pages.some((p) => cleanPages.has(p, r.rule)) ? notSeen : unverified).push(item);
    }
    return { status, notSeen, unverified, previousRuns: this.ledger().length };
  }

  // Record the run: registry update and a ledger line.
  commit({ runId, date, tool, target, pages, findings, digest, delta, reportDigest }) {
    mkdirSync(this.dir, { recursive: true });
    const reg = this.registry(findings);
    for (const f of findings) {
      const r = reg.findings[f.fingerprint] ?? { rule: f.rule, sc: f.sc, kind: f.kind, locator: f.locator, firstSeen: runId, pages: [], history: [] };
      const event = delta.status[f.fingerprint];
      if (event !== 'persisting') r.history.push({ run: runId, event });
      Object.assign(r, { status: 'open', kind: f.kind, lastSeen: runId });
      for (const o of f.occurrences) if (!r.pages.includes(o.page)) r.pages.push(o.page);
      reg.findings[f.fingerprint] = r;
    }
    for (const x of delta.notSeen) {
      const r = reg.findings[x.fingerprint];
      r.status = 'not-seen';
      r.history.push({ run: runId, event: 'not-seen' });
    }
    writeFileSync(this.registryFile, JSON.stringify(reg, null, 1));

    const entries = this.ledger();
    const body = {
      seq: entries.length + 1, runId, date, tool, target, pages,
      findings: { total: findings.length, fail: findings.filter((f) => f.kind === 'fail').length, review: findings.filter((f) => f.kind === 'review').length, digest },
      delta: { new: count(delta, 'new'), persisting: count(delta, 'persisting'), regressed: count(delta, 'regressed'), notSeen: delta.notSeen.length, unverified: delta.unverified.length },
      reportDigest,
      prev: entries.at(-1)?.hash ?? GENESIS,
    };
    const entry = { ...body, hash: sha(canonical(body)) };
    appendFileSync(this.ledgerFile, `${JSON.stringify(entry)}\n`);
    return entry;
  }
}

const count = (delta, s) => Object.values(delta.status).filter((v) => v === s).length;
