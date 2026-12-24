// Small apps with a break and a harmless rewrite of the same line, one for each way a break can hide: behind dice,
// behind a button that destroys, on a page nobody links to by file name, in an app that shows random things anyway.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const SERVER = `const http = require('http'), fs = require('fs'), path = require('path');
const T = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
http.createServer((q, s) => { let p = decodeURIComponent(q.url.split(/[?#]/)[0]); let f = path.join(__dirname, 'public', p); if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html'); if (!fs.existsSync(f)) { s.writeHead(404); return s.end('not here'); } s.writeHead(200, { 'content-type': T[path.extname(f)] || 'text/plain' }); s.end(fs.readFileSync(f)); }).listen(process.env.PORT);
`;
const page = (body, script) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>App</title></head><body>${body}<script type="module" src="${script}"></script></body></html>\n`;
const TOOLS = ['base64', 'colour', 'token', 'clock', 'slug', 'json', 'roman', 'words', 'reverse', 'binary', 'lorem', 'unit'];
const tool = (n) => ({
  roman: `const TABLE = {\n  M: 1000, CM: 900, D: 500, CD: 400, C: 100, XC: 90, L: 50,\n  XL: 40,\n  X: 10, IX: 9, V: 5, IV: 4, I: 1,\n};\nexport const toRoman = (n) => { let out = ''; for (const [k, v] of Object.entries(TABLE)) while (n >= v) { out += k; n -= v; } return out; };\nexport const view = (el) => { el.innerHTML = '<h2>Roman numerals</h2><p id="out">' + toRoman(42) + '</p><label>Number <input id="n" type="number"></label>'; el.querySelector('#n').oninput = (e) => { el.querySelector('#out').textContent = toRoman(Number(e.target.value)); }; };\n`,
  token: `export const view = (el) => { el.innerHTML = '<h2>Token</h2><p id="out"></p><button>New token</button>'; const roll = () => { el.querySelector('#out').textContent = crypto.randomUUID(); }; roll(); el.querySelector('button').onclick = roll; };\n`,
  clock: `export const view = (el) => { el.innerHTML = '<h2>Clock</h2><p>' + new Date().toISOString().slice(0, 16) + ' ' + Math.random().toFixed(6) + '</p>'; };\n`,
}[n] ?? `export const view = (el) => { el.innerHTML = '<h2>${n}</h2><button>Run ${n}</button><p id="out"></p>'; el.querySelector('button').onclick = () => { el.querySelector('#out').textContent = '${n} done'; }; };\n`);

export const APPS = {
  board: {
    files: {
      'public/index.html': page('<h1>Tiles</h1><p>Moves: <b id="moves">0</b></p><div id="grid"></div><button id="go">Move</button> <a class="restart" href="#" role="button">New Game</a>', '/js/game.js'),
      'public/js/input.js': "export class Input {\n  constructor() {\n    this.events = {};\n    document.querySelector('#go').addEventListener('click', () => this.emit('move'));\n    document.querySelector('.restart').addEventListener('click', (e) => this.restart(e));\n  }\n  on(name, fn) { (this.events[name] ||= []).push(fn); }\n  emit(name) { for (const fn of this.events[name] || []) fn(); }\n  restart(event) {\n    event.preventDefault();\n    this.emit('restart');\n  }\n}\n",
      'public/js/game.js': "import { Input } from './input.js';\nconst input = new Input();\nlet tiles = [], moves = 0;\nconst add = () => tiles.push(Math.random() < 0.9 ? 2 : 4);\nconst draw = () => { document.querySelector('#grid').innerHTML = tiles.map((t) => '<p>tile ' + t + ' at ' + Math.floor(Math.random() * 16) + '</p>').join(''); document.querySelector('#moves').textContent = moves; };\nconst setup = () => { tiles = []; moves = 0; add(); add(); draw(); };\ninput.on('move', () => { moves++; add(); draw(); });\ninput.on('restart', setup);\nsetup();\n",
    },
    file: 'public/js/input.js', line: "this.emit('restart');", broken: "this.emit('restrt');", same: "const name = 'restart'; this.emit(name);",
  },
  todos: {
    files: {
      'public/index.html': page('<h1>Todos</h1><form><label>New task <input name="t" type="text"></label><button>Add</button></form><h2 id="left"></h2><ul id="list"></ul>', '/app.js'),
      'public/app.js': "let tasks = ['Eat', 'Sleep', 'Repeat'].map((name) => ({ id: 'todo-' + crypto.randomUUID(), name, done: false }));\nfunction removeTask(id) {\n  tasks = tasks.filter((t) => id !== t.id);\n  draw();\n}\nfunction toggle(id) {\n  tasks = tasks.map((t) => (t.id === id ? { ...t, done: !t.done } : t));\n  draw();\n}\nfunction draw() {\n  document.querySelector('#left').textContent = tasks.filter((t) => !t.done).length + ' tasks remaining';\n  document.querySelector('#list').innerHTML = tasks.map((t) => '<li><input type=\"checkbox\" id=\"' + t.id + '\"' + (t.done ? ' checked' : '') + '><label for=\"' + t.id + '\">' + t.name + '</label> <button data-id=\"' + t.id + '\">Delete ' + t.name + '</button></li>').join('');\n  for (const b of document.querySelectorAll('#list button')) b.onclick = () => removeTask(b.dataset.id);\n  for (const b of document.querySelectorAll('#list input')) b.onchange = () => toggle(b.id);\n}\ndocument.querySelector('form').onsubmit = (e) => { e.preventDefault(); const name = e.target.t.value; if (name) tasks.push({ id: 'todo-' + crypto.randomUUID(), name, done: false }); e.target.reset(); draw(); };\ndraw();\n",
    },
    file: 'public/app.js', line: 'id !== t.id', broken: 'id === t.id', same: '!(id === t.id)',
  },
  checks: { like: 'todos', file: 'public/app.js', line: 'done: !t.done }', broken: 'done: t.done }', same: 'done: t.done !== true }' },
  tools: {
    files: {
      'public/index.html': page(`<nav>${TOOLS.map((t) => `<a href="/tools/?t=${t}">Open ${t}</a> `).join('')}</nav><h1>Tools</h1><p id="hello"></p>`, '/home.js'),
      'public/home.js': "document.querySelector('#hello').textContent = 'Welcome, visitor ' + Math.floor(Math.random() * 1e6);\n",
      'public/tools/index.html': page('<a href="/">Home</a><main></main>', '/tools/open.js'),
      'public/tools/open.js': "const name = new URLSearchParams(location.search).get('t');\nconst { view } = await import('/lib/' + name + '.service.js');\nview(document.querySelector('main'));\n",
      ...Object.fromEntries(TOOLS.map((t) => [`public/lib/${t}.service.js`, tool(t)])),
    },
    file: 'public/lib/roman.service.js', line: '  XL: 40,\n', broken: '', same: "  ['XL']: 40,\n",
  },
  nested: { like: 'todos', into: 'src', file: 'src/public/app.js', line: 'id !== t.id', broken: 'id === t.id', same: '!(id === t.id)' },
};

/** Write an app into `dir` as a repository: branch base0, then a commit with the break or the harmless rewrite. */
export function makeApp(dir, name, kind) {
  const app = APPS[name], files = { ...(app.files ?? APPS[app.like].files), 'server.js': SERVER, 'package.json': '{"name":"small","private":true}\n' }, under = app.into ? `${app.into}/` : '';
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8', windowsHide: true }); if (r.status) throw new Error(r.stderr); };
  for (const [p, text] of Object.entries(files)) { const f = join(dir, under + p); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); }
  git('init', '-q', '-b', 'base0'); git('add', '-A'); git('commit', '-qm', 'base');
  const text = files[app.file.slice(under.length)]; if (!text.includes(app.line)) throw new Error(`${name}: the line to change is not there`);
  git('checkout', '-qb', kind); writeFileSync(join(dir, app.file), text.replace(app.line, app[kind])); git('commit', '-qam', kind === 'broken' ? 'Tidy up' : 'Rewrite');
  return { start: `node ${under}server.js` };
}
