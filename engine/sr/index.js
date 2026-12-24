// Real-screen-reader layer: entry point for the checker.
//
//   import { Orca, auditPage } from './engine/sr/index.js';
//   const sr = await Orca.start({ network: 'loopback' });   // or 'offline'
//   const { transcript, findings } = await auditPage(sr, 'http://127.0.0.1:4101/');
//   await sr.close();
//
// findings: [{ type, kind: 'fail'|'review', element, role, sc, ref, message, evidence }]
// with `evidence` quoting the screen reader's exact utterances.
import { transcribe, PASSES } from './passes.js';
import { candidates, probe } from './probes.js';
import { crossCheck, probeIssues } from './crosscheck.js';

export { Orca, available as orcaAvailable, build as buildOrca } from './orca.js';
export { Nvda, available as nvdaAvailable } from './nvda.js';
export { transcribe, crossCheck, PASSES };

const FACT_ROLES = ['heading', 'banner', 'navigation', 'main', 'complementary', 'contentinfo', 'region', 'search',
  'form', 'dialog', 'alertdialog', 'button', 'link', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox',
  'combobox', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'slider', 'spinbutton', 'treeitem'];

/**
 * Transcribe a page with the screen reader, probe its controls, and cross-check.
 * @param {object} o  passes: which passes to run; probes: max controls to activate (0 = none)
 */
export async function auditPage(sr, url, { passes = PASSES, probes = 8 } = {}) {
  const t0 = Date.now();
  const transcript = await transcribe(sr, url, { passes });
  const facts = await sr.facts(FACT_ROLES);
  const results = [];
  if (probes > 0) {
    const t = Date.now();
    const reopen = () => sr.open(url);
    await reopen();
    for (const node of candidates(facts, probes)) {
      try {
        const r = await probe(sr, node, { reopen });
        if (r && probeIssues(r).length) {
          // Repeat on a fresh page before believing a silent announcement.
          await reopen();
          const { where, ...again } = (await probe(sr, node, { reopen })) ?? {};
          if (again.before) r.retry = again;
        }
        if (r) results.push(r);
      } catch (e) {
        results.push({ node, error: String(e.message ?? e) });
        await reopen().catch(() => {});
      }
    }
    transcript.probes = results.map((r) => ({
      element: r.node.path, role: r.node.role, key: r.key, utterance: r.text, before: r.before, after: r.after, error: r.error,
    }));
    transcript.probesMs = Date.now() - t;
  }
  const findings = crossCheck(transcript, facts, results.filter((r) => !r.error));
  transcript.ms = Date.now() - t0;
  const probesRaw = results.filter((r) => !r.error).map(({ where, ...r }) => r);
  return { transcript, facts, probes: probesRaw, findings };
}
