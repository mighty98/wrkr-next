(function () {
  'use strict';
  var vscode = acquireVsCodeApi();
  var app = document.getElementById('app');
  var state = vscode.getState() || { findings: [], filter: { check: 'all', severity: 'any' } };
  function draw() { var sc = app.querySelector('main'); var top = sc ? sc.scrollTop : 0; app.innerHTML = WrkrPanel.render(state); var m = app.querySelector('main'); if (m) m.scrollTop = top; }
  window.addEventListener('message', function (e) { if (e.data && e.data.type === 'state') { state = Object.assign({}, e.data.state, { filter: state.filter }); vscode.setState(state); draw(); } });
  app.addEventListener('click', function (e) {
    var t = e.target.closest('[data-filter-check],[data-filter-severity],[data-select],[data-act],[data-open]');
    if (!t) return;
    if (t.dataset.open) { e.preventDefault(); vscode.postMessage({ type: 'open', id: t.dataset.open }); return; }
    if (t.dataset.filterCheck) state.filter.check = t.dataset.filterCheck;
    else if (t.dataset.filterSeverity) state.filter.severity = t.dataset.filterSeverity;
    else if (t.dataset.select) { state.selectedId = t.dataset.select; vscode.postMessage({ type: 'select', id: t.dataset.select }); }
    else if (t.dataset.act) { vscode.postMessage({ type: t.dataset.act, id: t.dataset.id }); return; }
    vscode.setState(state); draw();
  });
  draw();
  vscode.postMessage({ type: 'ready' });
})();
