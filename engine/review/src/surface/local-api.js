// The agent list and Sign in, for the local thewrkr UI (`wrkr ui`, single user, this
// computer). Mount localApiHandler under the UI's own server, or run it alone with
// `wrkr-review local-api`. Loopback only, same origin only:
//   - binds 127.0.0.1; the Host header must be a loopback name (no DNS rebinding)
//   - every request must carry `X-Wrkr-Local: 1`, so another site's page cannot call
//     it (a custom header forces a CORS preflight, and we never allow one)
//   GET  /local/agents[?check=1]     every agent with its status
//   POST /local/agents/<id>/signin   start the agent's sign-in (a browser or a terminal window opens)
//   GET  /local/agents/<id>          that agent's status now (poll it after Sign in)
import http from 'node:http';
import { listAgents, allStatuses, agentStatus, signIn, rememberAgents } from '../model/agents.js';

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const running = new Map();

export function localApiHandler(deps = {}) {
  const d = { listAgents, allStatuses, agentStatus, signIn, ...deps };
  return async (req, res) => {
    const url = new URL(req.url, 'http://local');
    if (!url.pathname.startsWith('/local/agents')) return false;
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); return true; };
    if (!LOOPBACK.test(req.headers.host || '')) return send(403, { error: 'loopback only' });
    if (req.headers['x-wrkr-local'] !== '1') return send(403, { error: 'missing X-Wrkr-Local header' });
    const m = url.pathname.match(/^\/local\/agents(?:\/([\w.-]+))?(\/signin)?$/);
    if (!m) return send(404, { error: 'not found' });
    const [, id, signin] = m;
    try {
      if (!id && req.method === 'GET') {
        const list = await d.allStatuses({ deep: url.searchParams.get('check') === '1' });
        rememberAgents?.(await d.listAgents());
        return send(200, { agents: list });
      }
      const entry = id ? (await d.listAgents()).find((e) => e.id === id) : null;
      if (!entry) return send(404, { error: `no agent ${id}` });
      if (signin && req.method === 'POST') {
        if (!entry.installed) return send(409, { error: `${entry.label} is not installed` });
        if (!running.has(id)) {
          const job = { steps: [], done: false };
          running.set(id, job);
          d.signIn(entry, { interactive: false, onStep: (s) => job.steps.push(s) })
            .then((r) => { job.result = r; }).catch((e) => { job.error = String(e.message || e); })
            .finally(() => { job.done = true; setTimeout(() => running.delete(id), 60000); });
        }
        return send(202, { started: true, poll: `/local/agents/${id}` });
      }
      if (!signin && req.method === 'GET') {
        const job = running.get(id);
        if (job && !job.done) return send(200, { id, status: 'signing-in', steps: job.steps });
        const s = job?.result || await d.agentStatus(entry);
        return send(200, { ...s, ...(job?.error ? { error: job.error } : {}) });
      }
      return send(405, { error: 'method not allowed' });
    } catch (e) { return send(500, { error: String(e.message || e) }); }
  };
}

export function serveLocalApi({ port = 4319, host = '127.0.0.1', deps } = {}) {
  const handle = localApiHandler(deps);
  const server = http.createServer(async (req, res) => { if (!(await handle(req, res))) { res.writeHead(404); res.end(); } });
  return new Promise((resolve) => server.listen(port, host, () => { process.stderr.write(`thewrkr local agents API on http://${host}:${server.address().port}/local/agents\n`); resolve(server); }));
}
