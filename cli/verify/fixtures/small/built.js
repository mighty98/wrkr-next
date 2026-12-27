// Serves the folder it is started in as a build puts it out: every script has a word in its name that is another one as
// soon as anything in it is, and says where its lines come from.
const { createServer } = require('node:http'), { readFileSync } = require('node:fs'), { createHash } = require('node:crypto');
const names = new Map(), files = new Map();
const build = (file) => {
  if (names.has(file)) return names.get(file);
  const text = readFileSync(file, 'utf8').replace(/from '\.\/([\w.]+)'/g, (_, f) => `from '${build(f)}'`), lines = text.split('\n');
  const map = { version: 3, sources: [`../${file}`], names: [], mappings: lines.map((_, i) => (i ? 'AACA' : 'AAAA')).join(';') };
  const name = `/assets/${file.replace('.js', '')}-${createHash('sha256').update(text).digest('hex').slice(0, 8)}.js`;
  files.set(name, `${text}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`); names.set(file, name);
  return name;
};
files.set('/', readFileSync('index.html', 'utf8').replace(/src="\/([\w.]+)"/g, (_, f) => `src="${build(f)}"`));
createServer((q, r) => { const text = files.get(q.url); r.writeHead(text ? 200 : 404, { 'content-type': q.url === '/' ? 'text/html' : 'text/javascript' }).end(text); }).listen(process.env.PORT, () => console.log(`http://localhost:${process.env.PORT}`));
