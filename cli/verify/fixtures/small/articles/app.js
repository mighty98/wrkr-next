import { API } from './settings.js';
import { tagsOf, likes } from './article.js';

const $ = (s) => document.querySelector(s);
const api = async (method, path, body) => { const r = await fetch(API + path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) }); return r.status === 204 ? null : r.json(); };
let open = null;

async function list() {
  const all = await api('GET', '/articles');
  $('#count').textContent = `${all.length} articles`;
  $('#list').replaceChildren(...all.map((a) => { const li = document.createElement('li'), b = document.createElement('button'); b.textContent = a.title; b.onclick = () => show(a); li.append(b, ` ${likes(a.likes)}`); return li; }));
}
function show(a) {
  open = a; $('#open').hidden = !a;
  if (a) { $('#open h2').textContent = a.title; $('#open .tags').textContent = a.tags.length ? a.tags.map((t) => `#${t}`).join(' ') : 'no tags'; $('#like').textContent = `Like (${a.likes})`; }
}
$('#new').onsubmit = async (e) => { e.preventDefault(); const f = e.target.elements; show(await api('POST', '/articles', { title: f.title.value, tags: tagsOf(f.tags.value) })); e.target.reset(); await list(); };
$('#like').onclick = async () => { show(await api('PUT', `/articles/${open.id}`, { likes: open.likes + 1 })); await list(); };
$('#delete').onclick = async () => { await api('DELETE', `/articles/${open.id}`); show(null); await list(); };
$('#close').onclick = () => show(null);
list();
