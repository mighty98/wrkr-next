//! Web dashboard served at /wrkr/dashboard — single-page HTML+JS app.

/// Return the full dashboard HTML as a string.
/// Uses Tailwind CSS and Chart.js via CDN.
pub fn dashboard_html() -> String {
    r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>wrkr Dashboard</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: { extend: { fontFamily: { sans: ['JetBrains Mono', 'monospace'] } } }
    }
  </script>
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600;700&display=swap" rel="stylesheet">
  <style>
    body { font-family: 'JetBrains Mono', monospace; }
    .card { @apply rounded-xl border border-slate-700/50 bg-slate-800/40 backdrop-blur; }
    .metric-card { @apply p-4 rounded-lg border border-slate-600/40 bg-slate-800/60; }
    .badge-proven { @apply px-2 py-0.5 rounded text-xs font-medium bg-emerald-500/20 text-emerald-400; }
    .badge-failed { @apply px-2 py-0.5 rounded text-xs font-medium bg-rose-500/20 text-rose-400; }
    .badge-untested { @apply px-2 py-0.5 rounded text-xs font-medium bg-amber-500/20 text-amber-400; }
    .badge-stale { @apply px-2 py-0.5 rounded text-xs font-medium bg-slate-500/20 text-slate-400; }
  </style>
</head>
<body class="bg-slate-900 text-slate-200 min-h-screen">
  <div class="max-w-7xl mx-auto px-4 py-8">
    <header class="flex justify-between items-center mb-8">
      <div>
        <h1 class="text-2xl font-bold text-white tracking-tight">wrkr</h1>
        <p class="text-slate-400 text-sm mt-1">Context engine & proof dashboard</p>
      </div>
      <div class="flex gap-3 items-center">
        <button id="theme-toggle" class="px-3 py-1.5 rounded-lg bg-slate-700/50 hover:bg-slate-600/50 text-sm">Toggle theme</button>
        <button id="export-btn" class="px-3 py-1.5 rounded-lg bg-cyan-600/50 hover:bg-cyan-500/50 text-sm">Export JSON</button>
      </div>
    </header>

    <!-- Overview cards -->
    <section class="grid grid-cols-2 md:grid-cols-4 gap-4 mb-8">
      <div class="metric-card">
        <p class="text-slate-400 text-xs uppercase tracking-wider mb-1">Functions</p>
        <p class="text-2xl font-bold text-white" id="stat-functions">—</p>
        <p class="text-slate-500 text-xs mt-1"><span id="stat-proven">0</span> proven · <span id="stat-failed">0</span> failed</p>
      </div>
      <div class="metric-card">
        <p class="text-slate-400 text-xs uppercase tracking-wider mb-1">Coverage</p>
        <p class="text-2xl font-bold text-white" id="stat-coverage">—%</p>
      </div>
      <div class="metric-card">
        <p class="text-slate-400 text-xs uppercase tracking-wider mb-1">Vulnerabilities</p>
        <p class="text-2xl font-bold text-rose-400" id="stat-vulns">0</p>
      </div>
      <div class="metric-card">
        <p class="text-slate-400 text-xs uppercase tracking-wider mb-1">AI Safety Score</p>
        <p class="text-2xl font-bold" id="stat-safety">—</p>
        <p class="text-slate-500 text-xs mt-1" id="stat-risk">—</p>
      </div>
    </section>

    <!-- Timeline chart -->
    <section class="card p-6 mb-8">
      <h2 class="text-lg font-semibold text-white mb-4">Proof timeline</h2>
      <div class="h-64">
        <canvas id="timeline-chart"></canvas>
      </div>
    </section>

    <!-- Function table -->
    <section class="card p-6 mb-8">
      <h2 class="text-lg font-semibold text-white mb-4">Functions</h2>
      <div class="mb-4 flex gap-2 flex-wrap">
        <input type="text" id="filter-fn" placeholder="Filter by name..." class="px-3 py-2 rounded-lg bg-slate-800 border border-slate-600 text-sm w-48">
        <select id="filter-state" class="px-3 py-2 rounded-lg bg-slate-800 border border-slate-600 text-sm">
          <option value="">All states</option>
          <option value="proven">Proven</option>
          <option value="failed">Failed</option>
          <option value="untested">Untested</option>
          <option value="stale">Stale</option>
        </select>
      </div>
      <div class="overflow-x-auto max-h-96">
        <table class="w-full text-sm">
          <thead>
            <tr class="text-left text-slate-400 border-b border-slate-700">
              <th class="pb-2 font-medium cursor-pointer" data-sort="name">Name</th>
              <th class="pb-2 font-medium cursor-pointer" data-sort="file">File</th>
              <th class="pb-2 font-medium cursor-pointer" data-sort="state">State</th>
              <th class="pb-2 font-medium cursor-pointer" data-sort="coverage">Coverage</th>
              <th class="pb-2 font-medium">Crashes</th>
              <th class="pb-2 font-medium">Invariants</th>
              <th class="pb-2 font-medium">AI</th>
            </tr>
          </thead>
          <tbody id="functions-tbody">
          </tbody>
        </table>
      </div>
    </section>

    <!-- Vulnerabilities -->
    <section class="card p-6 mb-8">
      <h2 class="text-lg font-semibold text-white mb-4">Vulnerabilities</h2>
      <div class="space-y-2 max-h-64 overflow-y-auto" id="vulns-list">
      </div>
    </section>

    <!-- AI Safety -->
    <section class="card p-6 mb-8">
      <h2 class="text-lg font-semibold text-white mb-4">AI Safety Score</h2>
      <div class="flex items-center gap-6 mb-4">
        <div class="w-24 h-24 rounded-full border-4 flex items-center justify-center" id="safety-ring">
          <span class="text-2xl font-bold" id="safety-score-num">—</span>
        </div>
        <div>
          <p class="text-slate-400 text-sm" id="safety-breakdown">—</p>
          <p class="text-slate-500 text-xs mt-2" id="safety-risk">—</p>
        </div>
      </div>
      <ul class="list-disc list-inside text-sm text-slate-400 space-y-1" id="safety-recommendations">
      </ul>
    </section>

    <!-- Onboarding Wizard -->
    <section class="card p-6 mb-8 border-cyan-500/30" id="onboarding-wizard" style="display:none">
      <div class="flex justify-between items-center mb-4">
        <h2 class="text-lg font-semibold text-white">Setup</h2>
        <span class="text-xs text-cyan-400" id="onboarding-progress">—</span>
      </div>
      <div id="onboarding-steps" class="space-y-1"></div>
      <p class="text-xs text-slate-500 mt-3">Complete all steps to unlock full intelligence. Run <code class="text-cyan-400">wrkr index</code> to get started.</p>
    </section>

    <!-- Configuration Editor -->
    <section class="card p-6 mb-8">
      <div class="flex justify-between items-center mb-4">
        <h2 class="text-lg font-semibold text-white">Configuration</h2>
        <div class="flex gap-2 items-center">
          <span id="schedule-status" class="text-sm text-slate-500">—</span>
          <button onclick="saveConfig()" class="px-3 py-1 bg-cyan-600 hover:bg-cyan-500 rounded text-xs font-medium text-white">Save</button>
        </div>
      </div>
      <textarea id="config-editor" class="w-full h-48 bg-slate-800 border border-slate-600 rounded p-3 font-mono text-xs text-slate-200 resize-y" spellcheck="false"></textarea>
      <p id="config-status" class="text-xs text-slate-500 mt-2"></p>
    </section>

    <!-- Figma vs UI Comparison -->
    <section class="card p-6 mb-8" id="figma-section">
      <h2 class="text-lg font-semibold text-white mb-4">Figma vs UI</h2>
      <div class="flex gap-4 mb-4">
        <input id="figma-token" type="password" placeholder="Figma token" class="flex-1 bg-slate-800 border border-slate-600 rounded px-3 py-2 text-sm text-slate-200">
        <input id="figma-file-key" type="text" placeholder="File key" class="flex-1 bg-slate-800 border border-slate-600 rounded px-3 py-2 text-sm text-slate-200">
        <input id="figma-url" type="text" placeholder="URL (e.g. http://localhost:3000)" value="http://localhost:3000" class="flex-1 bg-slate-800 border border-slate-600 rounded px-3 py-2 text-sm text-slate-200">
        <button id="figma-run-btn" class="px-4 py-2 bg-cyan-600 hover:bg-cyan-500 rounded text-sm font-medium text-white">Compare</button>
      </div>
      <div id="figma-status" class="text-sm text-slate-400 mb-4" style="display:none"></div>
      <div class="flex gap-2 mb-3" id="figma-score-bar" style="display:none">
        <div class="metric-card flex-1 text-center">
          <p class="text-xs text-slate-500">Matched</p>
          <p class="text-lg font-bold" id="figma-matched">—</p>
        </div>
        <div class="metric-card flex-1 text-center">
          <p class="text-xs text-slate-500">Score</p>
          <p class="text-lg font-bold" id="figma-score">—</p>
        </div>
        <div class="metric-card flex-1 text-center">
          <p class="text-xs text-slate-500">Unmatched</p>
          <p class="text-lg font-bold" id="figma-unmatched">—</p>
        </div>
      </div>
      <div class="space-y-2 max-h-96 overflow-y-auto" id="figma-matches-list"></div>
    </section>
  </div>

  <script>
    const API = '/wrkr/api';
    let timelineChart = null;

    async function fetchJson(path) {
      const r = await fetch(API + path);
      if (!r.ok) throw new Error(r.statusText);
      return r.json();
    }

    async function loadOverview() {
      const d = await fetchJson('/overview');
      document.getElementById('stat-functions').textContent = d.functions_total || 0;
      document.getElementById('stat-proven').textContent = d.functions_proven || 0;
      document.getElementById('stat-failed').textContent = d.functions_failed || 0;
      document.getElementById('stat-coverage').textContent = d.coverage_avg != null ? (d.coverage_avg * 100).toFixed(1) + '%' : '—';
      document.getElementById('stat-vulns').textContent = d.vulnerabilities_total || 0;
      document.getElementById('stat-safety').textContent = d.ai_safety_score != null ? d.ai_safety_score + '/100' : '—';
      document.getElementById('stat-risk').textContent = d.risk_level || '—';
    }

    async function loadTimeline() {
      const d = await fetchJson('/timeline');
      const ctx = document.getElementById('timeline-chart').getContext('2d');
      const labels = (d || []).map((_, i) => i + 1);
      if (timelineChart) timelineChart.destroy();
      timelineChart = new Chart(ctx, {
        type: 'line',
        data: {
          labels,
          datasets: [
            { label: 'Coverage', data: (d || []).map(x => (x.coverage || 0) * 100), borderColor: '#22d3ee', fill: false, tension: 0.3 },
            { label: 'Proven', data: (d || []).map(x => x.proven || 0), borderColor: '#10b981', fill: false, tension: 0.3 },
            { label: 'Failed', data: (d || []).map(x => x.failed || 0), borderColor: '#f43f5e', fill: false, tension: 0.3 },
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { labels: { color: '#94a3b8' } } },
          scales: {
            x: { ticks: { color: '#64748b' } },
            y: { ticks: { color: '#64748b' } }
          }
        }
      });
    }

    async function loadFunctions() {
      const d = await fetchJson('/functions');
      const rows = (d || []).map(f => `
        <tr class="border-b border-slate-700/50 hover:bg-slate-800/30">
          <td class="py-2 font-mono text-cyan-400">${escapeHtml(f.name || f.fqn)}</td>
          <td class="py-2 text-slate-400 text-xs">${escapeHtml(f.file || '')}</td>
          <td class="py-2"><span class="badge-${(f.state || 'untested').toLowerCase()}">${escapeHtml(f.state || 'untested')}</span></td>
          <td class="py-2">${(f.coverage != null ? (f.coverage * 100).toFixed(1) + '%' : '—')}</td>
          <td class="py-2">${f.crashes || 0}</td>
          <td class="py-2">${f.invariants || 0}</td>
          <td class="py-2">${f.is_ai_generated ? '✓' : '—'}</td>
        </tr>
      `).join('');
      document.getElementById('functions-tbody').innerHTML = rows || '<tr><td colspan="7" class="py-4 text-slate-500 text-center">No functions</td></tr>';
    }

    async function loadVulnerabilities() {
      const d = await fetchJson('/vulnerabilities');
      const items = (d || []).map(v => `
        <div class="flex justify-between items-start py-2 border-b border-slate-700/30">
          <div>
            <span class="font-mono text-rose-400">${escapeHtml(v.id || '')}</span>
            <span class="text-slate-400 ml-2">${escapeHtml(v.package || '')}</span>
            <p class="text-slate-500 text-xs mt-1">${escapeHtml(v.summary || '')}</p>
          </div>
          <span class="text-xs px-2 py-0.5 rounded ${severityClass(v.severity)}">${escapeHtml(v.severity || '')}</span>
        </div>
      `).join('');
      document.getElementById('vulns-list').innerHTML = items || '<p class="text-slate-500 text-sm">No vulnerabilities</p>';
    }

    function severityClass(s) {
      return { critical: 'bg-rose-600/30 text-rose-400', high: 'bg-orange-600/30 text-orange-400', medium: 'bg-amber-600/30 text-amber-400' }[s?.toLowerCase()] || 'bg-slate-600/30 text-slate-400';
    }

    async function loadAiSafety() {
      const d = await fetchJson('/ai-safety');
      const score = d.score ?? 0;
      document.getElementById('safety-score-num').textContent = score;
      const ring = document.getElementById('safety-ring');
      ring.className = 'w-24 h-24 rounded-full border-4 flex items-center justify-center ' + (
        score >= 80 ? 'border-emerald-500' : score >= 60 ? 'border-amber-500' : score >= 40 ? 'border-orange-500' : 'border-rose-500'
      );
      document.getElementById('safety-breakdown').textContent = 
        `${d.ai_functions_tested || 0}/${d.ai_functions_total || 0} AI functions tested · ${d.ai_functions_proven || 0} proven · ${d.ai_functions_failed || 0} failed`;
      document.getElementById('safety-risk').textContent = 'Risk: ' + (d.risk_level || '—');
      const recs = (d.recommendations || []).map(r => `<li>${escapeHtml(r)}</li>`).join('');
      document.getElementById('safety-recommendations').innerHTML = recs || '<li class="text-slate-500">No recommendations</li>';
    }

    function escapeHtml(s) {
      const div = document.createElement('div');
      div.textContent = s || '';
      return div.innerHTML;
    }

    document.getElementById('theme-toggle').onclick = () => {
      document.documentElement.classList.toggle('dark');
    };

    document.getElementById('export-btn').onclick = async () => {
      const [overview, timeline, functions, vulns, safety] = await Promise.all([
        fetchJson('/overview'),
        fetchJson('/timeline'),
        fetchJson('/functions'),
        fetchJson('/vulnerabilities'),
        fetchJson('/ai-safety')
      ]);
      const blob = new Blob([JSON.stringify({ overview, timeline, functions, vulnerabilities: vulns, ai_safety: safety }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'wrkr-report.json';
      a.click();
    };

    document.getElementById('filter-fn').oninput = loadFunctions;
    document.getElementById('filter-state').onchange = loadFunctions;

    document.getElementById('figma-run-btn').onclick = async () => {
      const token = document.getElementById('figma-token').value;
      const fileKey = document.getElementById('figma-file-key').value;
      const url = document.getElementById('figma-url').value;
      if (!token || !fileKey) { alert('Enter Figma token and file key'); return; }
      const statusEl = document.getElementById('figma-status');
      statusEl.style.display = 'block';
      statusEl.textContent = 'Comparing Figma design to live page...';
      statusEl.className = 'text-sm text-cyan-400 mb-4';
      try {
        const r = await fetch('/wrkr/visual/figma-compare', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({ figma_token: token, file_key: fileKey, url })
        });
        const d = await r.json();
        if (d.error) { statusEl.textContent = 'Error: ' + d.error; statusEl.className = 'text-sm text-rose-400 mb-4'; return; }
        document.getElementById('figma-score-bar').style.display = 'flex';
        document.getElementById('figma-matched').textContent = d.matched_nodes + '/' + d.total_figma_nodes;
        document.getElementById('figma-score').textContent = d.overall_score;
        document.getElementById('figma-unmatched').textContent = (d.unmatched_figma || []).length;
        statusEl.textContent = 'Comparison complete';
        statusEl.className = 'text-sm text-emerald-400 mb-4';
        const list = document.getElementById('figma-matches-list');
        list.innerHTML = (d.matches || []).map(m => {
          const icon = m.deviations.length === 0 ? '<span class="text-emerald-400">✓</span>' : '<span class="text-rose-400">✗</span>';
          const devHtml = m.deviations.map(dv =>
            '<div class="ml-4 text-xs text-slate-500">✗ ' + escapeHtml(dv.property) + ': <span class="text-cyan-400">' + escapeHtml(dv.figma) +
            '</span> vs <span class="text-amber-400">' + escapeHtml(dv.actual) + '</span> <span class="' +
            (dv.severity === 'Critical' ? 'text-rose-400' : dv.severity === 'Major' ? 'text-amber-400' : 'text-slate-500') + '">[' + dv.severity + ']</span></div>'
          ).join('');
          const confirmBtn = m.confirmed ? '<span class="text-emerald-500 text-xs ml-2">CONFIRMED</span>' :
            '<button onclick="confirmFigmaMatch(\'' + m.figma_id + '\',' + m.dom_node_id + ')" class="text-xs text-cyan-400 hover:text-cyan-300 ml-2">confirm</button>' +
            '<button onclick="rejectFigmaMatch(\'' + m.figma_id + '\')" class="text-xs text-rose-400 hover:text-rose-300 ml-1">reject</button>';
          return '<div class="py-2 border-b border-slate-700/30">' +
            '<div class="flex items-center gap-2">' + icon +
            ' <span class="font-mono text-cyan-400">' + escapeHtml(m.figma_name) + '</span>' +
            ' <span class="text-slate-600">→</span>' +
            ' <span class="text-slate-300">&lt;' + escapeHtml(m.dom_tag) + '&gt;</span>' +
            ' <span class="text-slate-500 text-xs">"' + escapeHtml(m.dom_text.substring(0,40)) + '"</span>' +
            ' <span class="text-xs text-slate-600">' + m.match_method + ' ' + m.confidence + '</span>' +
            ' <span class="ml-auto text-sm font-medium ' + (parseFloat(m.compliance_score) > 80 ? 'text-emerald-400' : 'text-amber-400') + '">' + m.compliance_score + '</span>' +
            confirmBtn +
            '</div>' + devHtml + '</div>';
        }).join('') || '<p class="text-slate-500 text-sm">No matches found</p>';
        if ((d.unmatched_figma || []).length > 0) {
          list.innerHTML += '<div class="mt-4 pt-2 border-t border-slate-700"><p class="text-xs text-slate-500 mb-2">Unmatched Figma nodes:</p>' +
            d.unmatched_figma.map(n => '<span class="text-xs text-amber-500 mr-2">' + escapeHtml(n) + '</span>').join('') + '</div>';
        }
      } catch (e) { statusEl.textContent = 'Error: ' + e.message; statusEl.className = 'text-sm text-rose-400 mb-4'; }
    };

    async function confirmFigmaMatch(figmaId, domId) {
      await fetch('/wrkr/visual/figma-match', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ figma_node_id: figmaId, dom_node_id: domId })
      });
      document.getElementById('figma-run-btn').click();
    }

    async function rejectFigmaMatch(figmaId) {
      await fetch('/wrkr/visual/figma-reject', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ figma_node_id: figmaId })
      });
      document.getElementById('figma-run-btn').click();
    }

    // --- Onboarding ---
    async function checkOnboarding() {
      try {
        const r = await fetch('/wrkr/onboarding');
        const d = await r.json();
        if (!d.complete) {
          const wizard = document.getElementById('onboarding-wizard');
          if (wizard) {
            wizard.style.display = 'block';
            const stepsHtml = d.steps.map(s =>
              '<div class="flex items-center gap-3 py-2">' +
              (s.done ? '<span class="text-emerald-400 text-lg">&#10003;</span>' : '<span class="text-slate-600 text-lg">&#9675;</span>') +
              '<span class="' + (s.done ? 'text-slate-300' : 'text-slate-500') + '">' + escapeHtml(s.name) + '</span></div>'
            ).join('');
            document.getElementById('onboarding-steps').innerHTML = stepsHtml;
            document.getElementById('onboarding-progress').textContent =
              d.steps.filter(s => s.done).length + '/' + d.steps.length + ' complete';
          }
        }
      } catch(e) {}
    }

    // --- Config Editor ---
    async function loadConfig() {
      try {
        const r = await fetch('/wrkr/config');
        const d = await r.json();
        const el = document.getElementById('config-editor');
        if (el) {
          el.value = typeof d === 'string' ? d : JSON.stringify(d, null, 2);
        }
      } catch(e) {}
    }

    async function saveConfig() {
      const el = document.getElementById('config-editor');
      if (!el) return;
      try {
        const parsed = JSON.parse(el.value);
        const r = await fetch('/wrkr/config', {
          method: 'PUT',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(parsed)
        });
        const d = await r.json();
        document.getElementById('config-status').textContent = d.error ? 'Error: ' + d.error : 'Saved';
        document.getElementById('config-status').className = d.error ? 'text-xs text-rose-400 mt-2' : 'text-xs text-emerald-400 mt-2';
      } catch(e) {
        document.getElementById('config-status').textContent = 'Invalid JSON: ' + e.message;
        document.getElementById('config-status').className = 'text-xs text-rose-400 mt-2';
      }
    }

    // --- Schedule ---
    async function loadSchedule() {
      try {
        const r = await fetch('/wrkr/schedule');
        const d = await r.json();
        const el = document.getElementById('schedule-status');
        if (el) {
          el.textContent = d.enabled ? 'Enabled — full every ' + (d.full_scan_interval/3600) + 'h, delta every ' + (d.delta_scan_interval/60) + 'min' : 'Disabled';
          el.className = d.enabled ? 'text-sm text-emerald-400' : 'text-sm text-slate-500';
        }
      } catch(e) {}
    }

    (async () => {
      try {
        await Promise.all([loadOverview(), loadTimeline(), loadFunctions(), loadVulnerabilities(), loadAiSafety(), checkOnboarding(), loadConfig(), loadSchedule()]);
      } catch (e) {
        console.error(e);
      }
    })();
  </script>
</body>
</html>"#.to_string()
}
