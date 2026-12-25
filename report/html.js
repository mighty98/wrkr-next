// The HTML report: one self-contained file (inline CSS, JS and screenshots),
// readable without JavaScript (filters are progressive enhancement), built to
// pass the wrkr's own scan.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Inline `code` in templated explanations.
const md = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const DELTA_LABEL = { new: 'New', persisting: 'Persisting', regressed: 'Regressed', notSeen: 'Not seen again', unverified: 'Not re-checked' };
const LEVEL_LABEL = { A: 'Level A', AA: 'Level AA', AAA: 'Level AAA', 'best-practice': 'Best practice' };

const CSS = `
:root{--bg:#fff;--fg:#1b1b1f;--muted:#4a4a55;--line:#c9c9d1;--panel:#f4f4f7;--accent:#0b57d0;--fail:#a4161a;--fail-bg:#fde8e8;--review:#7a4a00;--review-bg:#fff2d6;--new:#5b2a86;--new-bg:#efe5fa;--ok:#1d6b35;--ok-bg:#e3f4e8;--focus:#0b57d0;--code:#f0f0f4}
@media (prefers-color-scheme:dark){:root{--bg:#141418;--fg:#ececf1;--muted:#b9b9c6;--line:#4a4a57;--panel:#1e1e25;--accent:#8ab4f8;--fail:#ffb3b0;--fail-bg:#4a1416;--review:#ffd58a;--review-bg:#3d2b05;--new:#dcc3ff;--new-bg:#33204a;--ok:#9be3b0;--ok-bg:#123321;--focus:#8ab4f8;--code:#24242c}}
*{box-sizing:border-box}
html{overflow-wrap:anywhere;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--fg)}
body{margin:0}
a{color:var(--accent)}
a:focus-visible,button:focus-visible,summary:focus-visible,select:focus-visible,input:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.skip{position:absolute;left:8px;top:-60px;background:var(--bg);color:var(--accent);padding:8px 12px;border:2px solid var(--accent);z-index:10}
.skip:focus{top:8px}
header,main,footer{max-width:1100px;margin:0 auto;padding:0 16px}
header{padding-top:24px;padding-bottom:8px;border-bottom:1px solid var(--line)}
h1{font-size:1.75rem;margin:0 0 4px;line-height:1.25;overflow-wrap:anywhere}
h2{font-size:1.4rem;margin:40px 0 12px;padding-top:8px;border-top:2px solid var(--line)}
h3{font-size:1.15rem;margin:28px 0 8px}
h4{font-size:1rem;margin:0;overflow-wrap:anywhere}
.meta{color:var(--muted);margin:0 0 8px}
nav ul{display:flex;flex-wrap:wrap;gap:4px 16px;padding:0;margin:8px 0;list-style:none}
nav a{display:inline-block;padding:8px 0}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:16px 0;padding:0;list-style:none}
.cards li{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px}
.cards strong{display:block;font-size:1.8rem;line-height:1.1}
.table-wrap{overflow-x:auto;max-width:100%}
table{border-collapse:collapse;width:100%;margin:8px 0 16px}
caption{text-align:left;font-weight:600;padding:4px 0}
th,td{border:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
thead th{background:var(--panel)}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
.badge{display:inline-block;border-radius:4px;padding:0 6px;font-size:.85rem;font-weight:600;border:1px solid currentColor;margin:2px 4px 2px 0}
.b-fail{color:var(--fail);background:var(--fail-bg)}
.b-review{color:var(--review);background:var(--review-bg)}
.b-new,.b-regressed{color:var(--new);background:var(--new-bg)}
.b-persisting{color:var(--ok);background:var(--ok-bg)}
.b-persisting{color:var(--muted);background:var(--panel)}
.b-plain{color:var(--muted);background:var(--panel)}
.rule{border:1px solid var(--line);border-radius:8px;padding:16px;margin:16px 0;background:var(--bg)}
.rule.fail{border-left:6px solid var(--fail)}
.rule.review{border-left:6px solid var(--review)}
.explain{display:grid;gap:8px;margin:8px 0 12px}
.explain p{margin:0}
blockquote{margin:0;padding:8px 12px;border-left:4px solid var(--line);background:var(--panel)}
blockquote p{margin:0 0 4px}
blockquote ul{margin:4px 0;padding-left:20px}
.finding{border-top:1px solid var(--line);padding:12px 0}
.finding:first-of-type{border-top:0}
.component{margin:8px 0;padding:8px 12px;border:1px dashed var(--line);border-radius:6px}
.component > p{margin:0 0 4px;color:var(--muted)}
details{margin:6px 0}
summary{cursor:pointer;padding:6px 0;color:var(--accent);font-weight:600}
.evidence{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}
@media (min-width:900px){.evidence.has-shot{grid-template-columns:minmax(0,1.1fr) minmax(0,1fr)}}
figure{margin:0}
figure img{max-width:100%;height:auto;border:1px solid var(--line);border-radius:4px;display:block}
figcaption{color:var(--muted);font-size:.9rem}
.evidence table{width:auto;max-width:100%}
.evidence th[scope=row]{white-space:nowrap;overflow-wrap:normal}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 12px;margin:0}
dt{font-weight:600}
dd{margin:0;overflow-wrap:anywhere}
pre{background:var(--code);padding:8px;border-radius:4px;overflow-x:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:.85rem;margin:4px 0}
code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.9em;background:var(--code);padding:0 3px;border-radius:3px}
pre code{background:none;padding:0}
.filters{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px 16px;margin:16px 0}
.filters fieldset{border:0;margin:0;padding:0;min-width:0;display:flex;flex-wrap:wrap;gap:12px 20px;align-items:flex-end}
.filters legend{font-weight:600;padding:0;margin-bottom:8px}
.filters label{display:flex;flex-direction:column;font-size:.9rem;gap:2px}
.filters label.check{flex-direction:row;align-items:center;gap:6px;min-height:44px}
.filters input[type=checkbox]{width:24px;height:24px;margin:0}
select{max-width:100%}
.filters label{max-width:100%}
select,input[type=search],button{font:inherit;color:var(--fg);background:var(--bg);border:1px solid var(--muted);border-radius:4px;min-height:44px;padding:6px 8px}
button{cursor:pointer}
.status{font-weight:600;margin:8px 0 0}
.note{background:var(--review-bg);color:var(--fg);border:1px solid var(--review);border-radius:8px;padding:12px 16px}
footer{color:var(--muted);font-size:.9rem;padding-top:24px;padding-bottom:40px;border-top:1px solid var(--line);margin-top:40px}
[hidden]{display:none!important}
`;

// Filters: show/hide findings by kind, level, criterion, delta, page and text.
const JS = `
(() => {
  const form = document.getElementById('filters');
  form.hidden = false;
  const items = [...document.querySelectorAll('.finding')];
  const status = document.getElementById('filter-status');
  const val = (n) => form.elements[n].value;
  const apply = () => {
    const kinds = [...form.querySelectorAll('input[name=kind]:checked')].map((i) => i.value);
    const level = val('level'), sc = val('sc'), delta = val('delta'), page = val('page'), q = val('q').trim().toLowerCase();
    let shown = 0;
    for (const el of items) {
      const d = el.dataset;
      const ok = kinds.includes(d.kind) && (!level || d.level === level) && (!sc || d.sc.split(' ').includes(sc))
        && (!delta || d.delta === delta) && (!page || d.pages.split('\\n').includes(page)) && (!q || el.textContent.toLowerCase().includes(q));
      el.hidden = !ok;
      if (ok) shown++;
    }
    for (const c of document.querySelectorAll('.component, .rule')) c.hidden = !c.querySelector('.finding:not([hidden])');
    for (const s of document.querySelectorAll('[data-section]')) {
      const empty = s.querySelector('.empty-filtered');
      if (empty) empty.hidden = !!s.querySelector('.rule:not([hidden])') || !s.querySelector('.rule');
    }
    status.textContent = 'Showing ' + shown + ' of ' + items.length + ' findings.';
  };
  form.addEventListener('input', apply);
  form.addEventListener('submit', (e) => e.preventDefault());
  form.addEventListener('reset', () => setTimeout(apply));
  apply();
})();
`;

function criterionBlock(sc, wcag) {
  const c = wcag[sc];
  if (!c) return '';
  return `<blockquote><p><strong><a href="${esc(c.url)}">WCAG ${esc(sc)} ${esc(c.handle)}</a></strong> (Level ${esc(c.level)}): ${esc(c.text)}</p>${c.details?.length ? `<ul>${c.details.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}</blockquote>`;
}

function badges(f) {
  return `<span class="badge b-${f.kind}">${f.kind === 'fail' ? 'Fail' : 'Needs review'}</span>`
    + `<span class="badge b-plain">${esc(LEVEL_LABEL[f.level])}</span>`
    + (f.delta ? `<span class="badge b-${f.delta}">${esc(DELTA_LABEL[f.delta])}</span>` : '');
}

function findingHtml(f, shots, pages) {
  const shot = shots[f.fingerprint];
  const roleName = f.name ? `${f.role ?? f.tag} “${f.name}”` : `${f.role ?? f.tag} (no accessible name)`;
  const details = [...new Set(f.occurrences.flatMap((o) => o.details))];
  const occ = f.occurrences.map((o) => `<li>${o.via ? esc(o.via) : `${esc(o.page)}${o.state !== 'initial' ? ` (state: ${esc(o.state)})` : ''}`}</li>`).join('');
  const styles = Object.entries(f.evidence.styles);
  return `<article class="finding" id="f-${f.fingerprint}" data-kind="${f.kind}" data-level="${esc(f.level)}" data-sc="${esc(f.sc.join(' ') || 'best-practice')}" data-delta="${esc(f.delta ?? '')}" data-pages="${esc(f.occurrences.map((o) => o.page).join('\n'))}">
<h4>${esc(roleName)}</h4>
<p>${badges(f)}</p>
<p class="meta">On ${esc(f.occurrences[0].page)}${f.occurrences.length > 1 ? ` and ${esc(plural(f.occurrences.length - 1, 'other page'))}` : ''} · Locator: <code>${esc(f.locator)}</code></p>
${details.length ? `<p>Measured: ${details.map(esc).join('; ')}</p>` : ''}
<details><summary>Evidence<span class="visually-hidden"> for ${esc(roleName)}</span></summary>
<div class="evidence${shot ? ' has-shot' : ''}">
${shot ? `<figure><img src="data:image/jpeg;base64,${shot}" alt="Screenshot of ${esc(roleName)} on ${esc(f.evidence.page)}, outlined in red, with the surrounding page."><figcaption>Element outlined in red, on ${esc(f.evidence.page)}.</figcaption></figure>`
    : `<p>No screenshot: ${f.evidence.connected === false ? 'the element was removed from the page during the check' : 'the element has no box on screen (hidden, zero-size or the whole document)'}.</p>`}
<div>
<dl>
<dt>Role</dt><dd>${esc(f.role ?? '(none exposed)')}</dd>
<dt>Accessible name</dt><dd>${f.name ? esc(f.name) : '<em>(empty)</em>'}</dd>
<dt>Element</dt><dd><code>&lt;${esc(f.tag)}&gt;</code></dd>
${f.groupSize > 1 ? `<dt>Component</dt><dd>same markup as ${esc(plural(f.groupSize - 1, 'other finding'))} (group ${esc(f.group)})</dd>` : ''}
<dt>Fingerprint</dt><dd><code>${esc(f.fingerprint)}</code></dd>
</dl>
${f.evidence.freshLoad ? '<p>The page removed this element while the checks ran (it re-rendered); this evidence was captured from a fresh load of the same page, at the same place in the document.</p>' : ''}
<p><strong>HTML</strong></p>
<pre><code>${esc(f.evidence.excerpt)}</code></pre>
${styles.length ? `<div class="table-wrap"><table><caption>Computed styles</caption><thead><tr><th scope="col">Property</th><th scope="col">Value</th></tr></thead><tbody>${styles.map(([k, v]) => `<tr><th scope="row"><code>${esc(k)}</code></th><td><code>${esc(v)}</code></td></tr>`).join('')}</tbody></table></div>` : ''}
<p><strong>Seen on</strong></p><ul>${occ}</ul>
</div></div></details>
</article>`;
}

function ruleHtml(rule, list, report, shots) {
  const x = list[0].explanation;
  const kind = list[0].kind;
  // Group by component (same markup); singletons stay flat.
  const groups = new Map();
  for (const f of list) { if (!groups.has(f.group)) groups.set(f.group, []); groups.get(f.group).push(f); }
  const body = [...groups.values()].map((g) => (g.length > 1
    ? `<div class="component"><p>${esc(plural(g.length, 'instance'))} of the same markup: likely one component, one fix.</p>${g.map((f) => findingHtml(f, shots)).join('')}</div>`
    : findingHtml(g[0], shots))).join('');
  const sc = [...new Set(list.flatMap((f) => f.sc))];
  return `<div class="rule ${kind}">
<h3 id="r-${esc(kind)}-${esc(rule.replace(/\W/g, '-'))}">${esc(x.title)} <span class="badge b-plain">${esc(plural(list.length, 'finding'))}</span></h3>
<p class="meta">Rule <code>${esc(rule)}</code>${x.url ? ` · <a href="${esc(x.url)}">rule documentation<span class="visually-hidden"> for ${esc(rule)}</span></a>` : ''}</p>
<div class="explain">
${sc.map((c) => criterionBlock(c, report.wcag)).join('')}
<p><strong>${kind === 'fail' ? 'Why it fails' : 'Why it needs review'}:</strong> ${md(x.why)}</p>
<p><strong>How to fix:</strong> ${md(x.fix)}</p>
</div>
${body}
</div>`;
}

function section(kind, findings, report, shots) {
  const list = findings.filter((f) => f.kind === kind);
  const byRule = new Map();
  for (const f of list) { if (!byRule.has(f.rule)) byRule.set(f.rule, []); byRule.get(f.rule).push(f); }
  return [...byRule.entries()].map(([r, l]) => ruleHtml(r, l, report, shots)).join('');
}

/** What a check left out on a page (`tried` of the page), and where its time was over, how it gets more. */
export const leftOut = (t) => `${t.check} ${t.tried ? `tried ${t.tried} of ${t.of}` : `could not be judged, none of ${t.of} could be tried`}: ${t.why}${t.over ? ` (it had ${t.over} seconds for this page; --check-seconds gives it more)` : ''}`;

export function renderHtml(report, shots = {}) {
  const s = report.summary;
  const target = report.run.target;
  const d = s.delta;
  const firstRun = d.previousRuns === 0;
  const pageOptions = report.pages.filter((p) => p.status === 'ok').map((p) => `<option value="${esc(p.key)}">${esc(p.key)}</option>`).join('');
  const scOptions = s.byCriterion.map((c) => `<option value="${esc(c.sc)}">${c.sc === 'best-practice' ? 'Best practice (no criterion)' : `${esc(c.sc)} ${esc(report.wcag[c.sc]?.handle ?? '')}`}</option>`).join('');
  const sevRows = ['fail', 'review'].flatMap((k) => ['A', 'AA', 'AAA', 'best-practice'].map((l) => [k, l, s.bySeverity[`${k}:${l}`] ?? 0])).filter(([, , n]) => n);
  const goneList = report.notSeen.length
    ? `<div class="table-wrap" tabindex="0" role="group" aria-label="Not seen again since the previous run (scrolls sideways on small screens)"><table><caption>Not seen again since the previous run</caption><thead><tr><th scope="col">Rule</th><th scope="col">Criteria</th><th scope="col">Element</th><th scope="col">Pages</th></tr></thead><tbody>${report.notSeen.map((f) => `<tr><td><code>${esc(f.rule)}</code></td><td>${esc(f.sc.join(', ') || 'best practice')}</td><td><code>${esc(f.locator)}</code></td><td>${esc(f.pages.join(', '))}</td></tr>`).join('')}</tbody></table></div>`
    : '';
  const failCount = s.fail, reviewCount = s.review;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The wrkr accessibility report: ${esc(target)}</title>
<style>${CSS}.visually-hidden{position:absolute!important;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap}</style>
</head>
<body>
<a class="skip" href="#main">Skip to the report</a>
<header>
<h1>Accessibility report: ${esc(target)}</h1>
<p class="meta">${esc(new Date(report.run.date).toUTCString())} · the wrkr ${esc(report.tool.version)} (checker ${esc(report.tool.checker)}, axe-core ${esc(report.tool.axe ?? 'n/a')}) · viewport ${report.run.viewport.width}×${report.run.viewport.height} · run ${esc(report.run.id)}</p>
<nav aria-label="Report sections"><ul>
<li><a href="#summary">Summary</a></li>
<li><a href="#changes">Changes since last run</a></li>
<li><a href="#failures">Failures (${failCount})</a></li>
<li><a href="#review">Needs review (${reviewCount})</a></li>
<li><a href="#pages">Pages</a></li>${report.interactions ? '<li><a href="#interactions">Interaction reach</a></li>' : ''}
<li><a href="#ledger">Run ledger</a></li>
</ul></nav>
</header>
<main id="main" tabindex="-1">
<h2 id="summary">Summary</h2>
<ul class="cards">
<li><strong>${failCount}</strong> failures of WCAG criteria</li>
<li><strong>${reviewCount}</strong> items needing human review</li>
<li><strong>${s.components}</strong> distinct components (same markup grouped)</li>
<li><strong>${report.pages.filter((p) => p.status === 'ok').length}</strong> of ${report.pages.length} pages checked</li>
<li><strong>${firstRun ? '–' : d.new + d.regressed}</strong> new or regressed${firstRun ? ' (first run)' : ''}</li>
<li><strong>${firstRun ? '–' : d.notSeen}</strong> not seen again since the last run</li>
</ul>
<p>A <strong>failure</strong> is a measured violation of a WCAG 2.2 success criterion. An item that <strong>needs review</strong> is something the wrkr detected but cannot decide: a person must judge it. Findings with the same rule and the same markup are grouped as one component. Severity is reported as the outcome and the WCAG conformance level of the criterion (A is the minimum level); the wrkr does not invent impact scores.</p>
<div class="table-wrap" tabindex="0" role="group" aria-label="Findings by WCAG criterion (scrolls sideways on small screens)"><table>
<caption>Findings by WCAG criterion</caption>
<thead><tr><th scope="col">Criterion</th><th scope="col">Level</th><th scope="col" class="n">Failures</th><th scope="col" class="n">Needs review</th></tr></thead>
<tbody>${s.byCriterion.map((c) => {
    const w = report.wcag[c.sc];
    return `<tr><th scope="row">${w ? `<a href="${esc(w.url)}">${esc(c.sc)} ${esc(w.handle)}</a>` : 'Best practice (no WCAG criterion)'}</th><td>${esc(w?.level ?? '–')}</td><td class="n">${c.fail}</td><td class="n">${c.review}</td></tr>`;
  }).join('')}</tbody>
</table></div>
<div class="table-wrap" tabindex="0" role="group" aria-label="Findings by severity (scrolls sideways on small screens)"><table>
<caption>Findings by severity</caption>
<thead><tr><th scope="col">Outcome</th><th scope="col">Level</th><th scope="col" class="n">Findings</th></tr></thead>
<tbody>${sevRows.map(([k, l, n]) => `<tr><th scope="row">${k === 'fail' ? 'Failure' : 'Needs review'}</th><td>${esc(LEVEL_LABEL[l])}</td><td class="n">${n}</td></tr>`).join('')}</tbody>
</table></div>

<h2 id="changes">Changes since last run</h2>
${firstRun ? `<p>This is the first run recorded in the store (<code>${esc(report.run.store)}</code>). The next run will report new, persisting and returning findings, and those that were not seen again.</p>`
    : `<ul class="cards">
<li><strong>${d.new}</strong> new</li>
<li><strong>${d.regressed}</strong> regressed (not seen in an earlier run, back now)</li>
<li><strong>${d.persisting}</strong> persisting</li>
<li><strong>${d.notSeen}</strong> not seen again: repaired, or something that comes and goes</li>
<li><strong>${d.unverified}</strong> not re-checked</li>
</ul>
<p>Compared with ${esc(plural(d.previousRuns, 'previous run'))} in <code>${esc(report.run.store)}</code>. “Fixed” means a page where the finding was seen before was checked again, with every check completing, and the finding is gone. “Not re-checked” findings were on pages not scanned this time (or where a check errored) and stay open.</p>
${goneList}`}

<form id="filters" class="filters" hidden aria-labelledby="filters-legend">
<fieldset>
<legend id="filters-legend">Filter findings</legend>
<label class="check"><input type="checkbox" name="kind" value="fail" checked> Failures</label>
<label class="check"><input type="checkbox" name="kind" value="review" checked> Needs review</label>
<label>Level<select name="level"><option value="">Any level</option><option value="A">Level A</option><option value="AA">Level AA</option><option value="AAA">Level AAA</option><option value="best-practice">Best practice</option></select></label>
<label>Criterion<select name="sc"><option value="">Any criterion</option>${scOptions}</select></label>
<label>Change<select name="delta"><option value="">Any</option><option value="new">New</option><option value="regressed">Regressed</option><option value="persisting">Persisting</option></select></label>
<label>Page<select name="page"><option value="">Any page</option>${pageOptions}</select></label>
<label>Search<input type="search" name="q" placeholder="role, name, rule…"></label>
<button type="reset">Clear filters</button>
</fieldset>
<p id="filter-status" class="status" role="status" aria-live="polite"></p>
</form>

<section data-section="fail" aria-labelledby="failures">
<h2 id="failures">Failures</h2>
${failCount ? section('fail', report.findings, report, shots) : '<p>No failures were measured.</p>'}
<p class="empty-filtered" hidden>No failures match the filters.</p>
</section>

<section data-section="review" aria-labelledby="review">
<h2 id="review">Needs human review</h2>
<p class="note">These items are <strong>not</strong> failures. The wrkr found something that may fail a criterion but cannot decide on its own (for example whether alternative text is meaningful or whether a link's context explains it). Each needs a person to judge; record the decision and it will persist across runs.</p>
${reviewCount ? section('review', report.findings, report, shots) : '<p>Nothing needs review.</p>'}
<p class="empty-filtered" hidden>No review items match the filters.</p>
</section>

<h2 id="pages">Pages checked</h2>
<div class="table-wrap" tabindex="0" role="group" aria-label="Pages and states (scrolls sideways on small screens)"><table>
<caption>Pages and states</caption>
<thead><tr><th scope="col">Page</th><th scope="col">State</th><th scope="col">Title</th><th scope="col" class="n">Failures</th><th scope="col" class="n">Review</th><th scope="col">Status</th></tr></thead>
<tbody>${report.pages.map((p) => `<tr><th scope="row"><a href="${esc(p.url)}">${esc(p.key)}</a></th><td>${esc(p.state.label)}${p.state.id !== 'initial' && p.state.how ? `<br><small>${esc(p.state.how)}</small>` : ''}</td><td>${esc(p.title ?? '')}</td><td class="n">${p.fail}</td><td class="n">${p.review}</td><td>${p.status === 'ok' ? (p.checkErrors.length ? `checked; ${esc(plural(p.checkErrors.length, 'check'))} errored: ${p.checkErrors.map((e) => `${esc(e.check)} (${esc(e.error)})`).join('; ')}` : 'all checks completed') + (p.tried ?? []).filter((t) => t.why && !(t.told && t.tried)).map((t) => `; ${esc(leftOut(t))}`).join('') : esc(`${p.status}: ${p.error ?? ''}`)}</td></tr>`).join('')}</tbody>
</table></div>
${interactionsSection(report.interactions)}
<h2 id="ledger">Run ledger</h2>
<p>Every run appends a line to <code>ledger.jsonl</code> in the store, holding the run id, date, tool versions, pages and a digest of the findings, plus the hash of the previous line. Changing or removing any past run breaks the chain. Verification of this store: <strong>${report.ledger.verified.ok ? `intact (${esc(plural(report.ledger.verified.entries, 'run'))})` : `BROKEN: ${esc(report.ledger.verified.problems.join('; '))}`}</strong>.</p>
<div class="table-wrap" tabindex="0" role="group" aria-label="Runs, newest last (scrolls sideways on small screens)"><table>
<caption>Runs, newest last</caption>
<thead><tr><th scope="col" class="n">#</th><th scope="col">Date</th><th scope="col" class="n">Failures</th><th scope="col" class="n">Review</th><th scope="col" class="n">New</th><th scope="col" class="n">Not seen again</th><th scope="col">Hash</th></tr></thead>
<tbody>${report.ledger.history.map((e) => `<tr><th scope="row" class="n">${e.seq}</th><td>${esc(e.date)}</td><td class="n">${e.findings.fail}</td><td class="n">${e.findings.review}</td><td class="n">${e.delta.new}</td><td class="n">${(e.delta.notSeen ?? e.delta.fixed)}</td><td><code>${esc(e.hash.slice(0, 16))}</code></td></tr>`).join('')}</tbody>
</table></div>
</main>
<footer>
<p>Generated by the wrkr ${esc(report.tool.version)}. The wrkr reports measurements and items for review; it does not certify conformance. WCAG criterion text: ${esc(report.wcagSource.license)}</p>
</footer>
<script>${JS}</script>
</body>
</html>
`;
}

// Interaction reach (cli/interactions.js): controls found, acted on, revealing
// a state; the ones not acted on, with the reason.
function interactionsSection(x) {
  if (!x) return '';
  const reasons = Object.entries(x.reasons ?? {}).sort((a, b) => b[1] - a[1]);
  return `
<h2 id="interactions">Interaction reach</h2>
<p>${esc(plural(x.found, 'control'))} found on ${esc(plural(x.starts, 'page state'))}: ${x.acted} acted on (clicked, hovered or submitted), ${x.revealing} revealed a state not seen before; ${esc(plural(x.states, 'revealed state'))} checked above, each listed with the interactions that open it.${x.notExplored?.length ? ` Not explored: ${x.notExplored.map((n) => `${esc(n.start)} (${esc(n.reason)})`).join('; ')}.` : ''}</p>
${x.ceilings?.length ? `<p>The time ceiling on revealing a page state (--reveal-minutes) left controls not acted on: ${x.ceilings.map((c) => `${esc(c.start)}: ${c.left}`).join('; ')}.</p>` : ''}
${reasons.length ? `<ul>${reasons.map(([r, n]) => `<li>${n}: ${esc(r)}</li>`).join('')}</ul>` : ''}
${x.unreached.length ? `<div class="table-wrap" tabindex="0" role="group" aria-label="Controls not acted on (scrolls sideways on small screens)"><table>
<caption>Controls not acted on${x.unreachedTotal > x.unreached.length ? ` (first ${x.unreached.length} of ${x.unreachedTotal})` : ''}</caption>
<thead><tr><th scope="col">Where</th><th scope="col">Control</th><th scope="col">Reason</th></tr></thead>
<tbody>${x.unreached.map((c) => `<tr><td>${esc(c.via ? `${c.start} › ${c.via}` : c.start)}</td><td>${esc(c.action)} "${esc(c.text)}"<br><small><code>${esc(c.path)}</code></small></td><td>${esc(c.reason)}</td></tr>`).join('')}</tbody>
</table></div>` : '<p>Every control found was acted on.</p>'}
`;
}
