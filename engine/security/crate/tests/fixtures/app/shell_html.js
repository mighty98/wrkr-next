const { spawn } = require('child_process');
const express = require('express');
const app = express();
app.get('/label', (req, res) => {
  spawn('sh', ['-c', `label-driver --preset ${req.query.preset}`]);
  spawn(`pandoc ${req.query.src} -o out.pdf`, { shell: true });
  spawn('pandoc', [req.query.src, '-o', 'out.pdf']);
  res.sendStatus(204);
});
export async function GET(request) {
  const name = new URL(request.url).searchParams.get('name');
  if (name === 'json') return new Response(JSON.stringify({ name }), { headers: { 'Content-Type': 'application/json' } });
  return new Response(`<h1>${name}</h1>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
class Card { constructor(s) { this.s = s; } show(v) { return this.s.bypassSecurityTrustHtml(v); } fixed() { return this.s.bypassSecurityTrustHtml('<b>ok</b>'); } }
module.exports = { Card };
