import { words } from './words.js';

const $ = (s) => document.querySelector(s);
let ahead = null, now = null;
const load = async (name, signal) => (await fetch(`/${name}.json`, { signal })).json();
// a place is loaded ahead once the pointer rests on its link; whoever goes somewhere else in the meantime calls that off
for (const a of document.querySelectorAll('a')) {
  const name = a.hash.slice(1); let rests;
  a.onmousemove = () => { clearTimeout(rests); rests = setTimeout(() => { ahead?.stop.abort(); const stop = new AbortController(); ahead = { name, stop, place: load(name, stop.signal) }; ahead.place.catch(() => {}); }, 20); };
  a.onclick = () => { clearTimeout(rests); go(name); };
}
async function go(name) {
  now?.abort();
  const mine = now = new AbortController(); let from = 'loaded ahead', place;
  if (ahead?.name === name) place = ahead.place; else { ahead?.stop.abort(); from = 'just loaded'; place = load(name, mine.signal); }
  ahead = null;
  try { const p = await place; if (now !== mine) return; $('h1').textContent = p.name; $('#told').textContent = `${words(p)} (${from})`; } catch (e) { if (e.name !== 'AbortError') throw e; }
}
go('oslo');
