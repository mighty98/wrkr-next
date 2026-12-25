// Serves the folder it is started in. In the copy verify makes of the changed version every answer comes late: two
// versions never answer equally fast, and nothing may come of it.
const { createServer } = require('node:http'), { readFile } = require('node:fs/promises'), { extname, join } = require('node:path');
const late = /wrkr-verify-head/.test(process.cwd()) ? 160 : 0, types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };
// (An app can have a server of its own beside its files: own.js gives { type, body } for what it answers itself.)
let own = () => null; try { own = require(join(process.cwd(), 'own.js')); } catch { /* it has none */ }
createServer((q, r) => setTimeout(async () => {
  if (q.url === '/never') return;   // some servers take their time
  const said = own(new URL(q.url, 'http://x')); if (said) return r.writeHead(200, { 'content-type': said.type }).end(said.body);
  const path = new URL(q.url, 'http://x').pathname, file = path === '/' ? 'index.html' : path.slice(1);
  try { const text = await readFile(join(process.cwd(), file)); r.writeHead(200, { 'content-type': types[extname(file)] ?? 'text/plain' }).end(text); } catch { r.writeHead(404).end(); }
}, late * (0.5 + Math.random()))).listen(process.env.PORT, () => console.log(`http://localhost:${process.env.PORT}`));
