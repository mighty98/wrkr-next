// Renders the findings panel's HTML from a state object. Runs in the webview and in node (tests).
// Everything that comes from a finding goes through esc(): findings carry text from the code
// under review and from an AI.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WrkrPanel = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var NAMES = { review: 'Code review', verify: 'Test and verify', security: 'Security', accessibility: 'Accessibility', 'agent-readiness': 'Agent readiness' };
  var CHECKS = ['review', 'verify', 'security', 'accessibility', 'agent-readiness'];
  var SEV = [['any', 'Any severity'], ['high', 'Critical and high'], ['medium', 'Medium'], ['low', 'Low and info']];

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function group(sev) { return sev === 'critical' || sev === 'high' ? 'high' : sev === 'medium' ? 'medium' : 'low'; }
  function visible(f, filter) {
    var c = !filter || !filter.check || filter.check === 'all' || f.check === filter.check;
    var s = !filter || !filter.severity || filter.severity === 'any' || group(f.severity) === filter.severity;
    return c && s;
  }
  function where(f) { return f.file ? f.file + (f.line ? ':' + f.line : '') : (f.url || ''); }

  function nav(state) {
    var byCheck = {}; state.findings.forEach(function (f) { byCheck[f.check] = (byCheck[f.check] || 0) + 1; });
    var cur = (state.filter && state.filter.check) || 'all';
    var h = '<h2 class="eyebrow">Check</h2><ul class="nav" role="list">';
    h += '<li><button data-filter-check="all" aria-pressed="' + (cur === 'all') + '">All checks <span class="n">' + state.findings.length + '</span></button></li>';
    CHECKS.forEach(function (c) {
      h += '<li><button data-filter-check="' + c + '" aria-pressed="' + (cur === c) + '">' + esc(NAMES[c]) + ' <span class="n">' + (byCheck[c] || 0) + '</span></button></li>';
    });
    h += '</ul><h2 class="eyebrow">Severity</h2><ul class="nav" role="list">';
    var sc = (state.filter && state.filter.severity) || 'any';
    SEV.forEach(function (s) { h += '<li><button data-filter-severity="' + s[0] + '" aria-pressed="' + (sc === s[0]) + '">' + s[1] + '</button></li>'; });
    h += '</ul>';
    h += '<div class="actions"><button class="primary" data-act="check"' + (state.running ? ' disabled' : '') + '>' + (state.running ? 'Checking…' : 'Check my change') + '</button>';
    h += '<button data-act="checkBranch"' + (state.running ? ' disabled' : '') + '>Check this branch</button></div>';
    return h;
  }

  function list(state) {
    var rows = state.findings.filter(function (f) { return visible(f, state.filter); });
    var h = '<h1>Findings</h1>';
    h += '<p class="lede">Everything open across the checks, worst first. Open one to accept its fix, get it explained, or mark it not a problem.</p>';
    if (state.error) h += '<p class="error" role="alert">' + esc(state.error) + '</p>';
    if (!rows.length) {
      var runs = state.runs || [];
      h += !state.ranAt ? '<p class="empty">No check has run yet. Choose Check my change.</p>' : state.findings.length ? '<p class="empty">Nothing matches this filter.</p>'
        // (What a check says that lists nothing is the command's word: also what the team had answered, and what was not proved.)
        : runs.map(function (r) { return '<p class="empty">' + esc(NAMES[r.check] || r.check) + ': ' + esc(r.found ? 'nothing open any more' : String(r.headline).replace(/\.$/, '')) + '.</p>'; }).join('');
    }
    h += '<ul class="rows" role="list">';
    rows.forEach(function (f) {
      var sel = state.selectedId === f.id;
      h += '<li><button class="row sev-' + group(f.severity) + '" data-select="' + esc(f.id) + '" aria-current="' + sel + '">' +
        '<span class="dot" aria-hidden="true"></span><span class="t">' + esc(f.title) + '</span>' +
        '<span class="sub">' + esc(NAMES[f.check] || f.check) + (where(f) ? ' · <code>' + esc(where(f)) + '</code>' : '') + '</span>' +
        '<span class="sevl">' + esc(f.severity) + '</span></button></li>';
    });
    return h + '</ul>';
  }

  function details(state) {
    var f = state.findings.filter(function (x) { return x.id === state.selectedId; })[0];
    var h = '';
    if (!f) {
      h += '<h2 class="eyebrow">Details</h2><p class="muted">Select a finding.</p>';
      if (state.ai) h += '<div class="kv"><span>AI</span><b>' + esc(state.ai) + '</b></div>';
      var usd = (state.runs || []).reduce(function (s, r) { return s + (r.usd || 0); }, 0);
      if (state.ranAt) h += '<div class="kv"><span>Cost of this check</span><b>$' + usd.toFixed(2) + '</b></div>';
      return h;
    }
    h += '<h2 class="eyebrow">' + esc(NAMES[f.check] || f.check) + ' · ' + esc(f.severity) + '</h2>';
    h += '<p class="ftitle">' + esc(f.title) + '</p>';
    if (f.message) h += '<div class="kv"><span>Evidence</span><p>' + esc(f.message) + '</p></div>';
    if (where(f)) h += '<div class="kv"><span>Where</span><p>' + (f.file ? '<a href="#" data-open="' + esc(f.id) + '"><code>' + esc(where(f)) + '</code></a>' : '<code>' + esc(where(f)) + '</code>') + '</p></div>';
    if (f.rule) h += '<div class="kv"><span>Rule</span><p>' + esc(f.rule) + '</p></div>';
    if (f.howChecked) h += '<div class="kv"><span>How it was checked</span><p>' + esc(f.howChecked) + '</p></div>';
    if (f.snippet) h += '<pre class="snip">' + esc(f.snippet) + '</pre>';
    if (f.ai) h += '<div class="kv"><span>Found by</span><p>AI: ' + esc(f.ai) + '</p></div>';
    var busy = state.busy === f.id;
    h += '<div class="actions"><button class="primary" data-act="fix" data-id="' + esc(f.id) + '"' + (busy ? ' disabled' : '') + '>Fix</button>' +
      '<button data-act="explain" data-id="' + esc(f.id) + '"' + (busy ? ' disabled' : '') + '>Explain</button>' +
      '<button data-act="dismiss" data-id="' + esc(f.id) + '"' + (busy ? ' disabled' : '') + '>Not a problem</button></div>';
    if (busy) h += '<p class="muted">Working…</p>';
    if (state.explanation && state.explanation.id === f.id) h += '<div class="kv"><span>Explanation</span><pre class="expl">' + esc(state.explanation.text) + '</pre></div>';
    return h;
  }

  function render(state) {
    state = state || { findings: [] };
    state.findings = state.findings || [];
    var status = state.running ? 'Checking…' : state.ranAt ? state.findings.length + ' open' : 'No check yet';
    return '<div class="grid"><nav aria-label="Filters">' + nav(state) + '</nav><main>' + list(state) + '</main><aside aria-label="Details">' + details(state) + '</aside></div>' +
      '<footer><span>' + esc(state.repo || 'this folder') + ' · ' + esc(status) + '</span><span>' + (state.ai ? 'AI: ' + esc(state.ai) : '') + '</span></footer>';
  }

  return { render: render, esc: esc, group: group, visible: visible };
}));
