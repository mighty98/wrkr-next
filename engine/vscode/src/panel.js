'use strict';
// The findings panel: an editor tab (three panes) and the sidebar view (the same, stacked).
// Both draw media/panel-render.js from the one state the extension keeps.
const vscode = require('vscode');
const crypto = require('node:crypto');

function html(webview, extUri) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const u = (f) => webview.asWebviewUri(vscode.Uri.joinPath(extUri, 'media', f));
  const csp = `default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="${u('panel.css')}"><title>the wrkr</title></head>` +
    `<body><div id="app" style="display:contents"></div><script nonce="${nonce}" src="${u('panel-render.js')}"></script><script nonce="${nonce}" src="${u('panel.js')}"></script></body></html>`;
}

class PanelHost {
  /** @param {vscode.Uri} extUri @param {() => object} getState @param {(msg: object) => void} onMessage */
  constructor(extUri, getState, onMessage) {
    this.extUri = extUri; this.getState = getState; this.onMessage = onMessage;
    this.views = new Set();
    this.panel = null;
  }

  attach(webview) {
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extUri, 'media')] };
    webview.html = html(webview, this.extUri);
    this.views.add(webview);
    const sub = webview.onDidReceiveMessage((m) => {
      if (m?.type === 'ready') this.push(webview);
      else this.onMessage(m);
    });
    return { dispose: () => { sub.dispose(); this.views.delete(webview); } };
  }

  open() {
    if (this.panel) { this.panel.reveal(vscode.ViewColumn.Beside, true); return this.panel; }
    this.panel = vscode.window.createWebviewPanel('wrkr.panel', 'the wrkr: findings', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, { enableScripts: true, retainContextWhenHidden: true });
    const d = this.attach(this.panel.webview);
    this.panel.onDidDispose(() => { d.dispose(); this.panel = null; });
    return this.panel;
  }

  push(webview) { webview.postMessage({ type: 'state', state: this.getState() }); }
  refresh() { for (const w of this.views) this.push(w); }
}

class SidebarView {
  constructor(host) { this.host = host; }
  resolveWebviewView(view) {
    const d = this.host.attach(view.webview);
    view.onDidDispose(() => d.dispose());
  }
}

module.exports = { PanelHost, SidebarView, html };
