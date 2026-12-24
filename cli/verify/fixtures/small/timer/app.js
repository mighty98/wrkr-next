import { left, clock, open } from '/session.js';

const words = {
  en: { title: 'Focus', start: 'Start', pause: 'Pause', resume: 'Resume', more: '5 more minutes', reset: 'Reset', save: 'Add task', language: 'Deutsch', count: (n) => `${n} open` },
  de: { title: 'Fokus', start: 'Los', pause: 'Pause machen', resume: 'Weiter', more: '5 Minuten mehr', reset: 'Zurück', save: 'Aufgabe dazu', language: 'English', count: (n) => `${n} offen` },
};
const saved = JSON.parse(localStorage.getItem('focus') ?? 'null');
const state = saved ?? { language: 'en', length: 25 * 60_000, tasks: [], session: null };
let quotes = [];
const $ = (id) => document.getElementById(id);

// Drawing is put off until whatever is going on is over, as the frameworks do it.
const channel = new MessageChannel();
let due = false;
channel.port1.onmessage = () => { due = false; draw(); };
const redraw = () => { if (!due) { due = true; channel.port2.postMessage(0); } };
const change = (f) => { f(state); localStorage.setItem('focus', JSON.stringify(state)); redraw(); };

function draw() {
  const w = words[state.language], s = state.session;
  for (const id of ['title', 'more', 'reset', 'save', 'language']) $(id).textContent = w[id];
  $('start').textContent = !s ? w.start : s.end ? w.pause : w.resume;
  $('time').textContent = clock(s ? left(s, Date.now()) : state.length);
  $('quote').textContent = quotes.length ? quotes[Math.floor(Date.now() / 60_000) % quotes.length][state.language] : '';
  $('tasks').replaceChildren(...state.tasks.map((t, i) => {
    const li = document.createElement('li'), box = document.createElement('input'), label = document.createElement('label');
    box.type = 'checkbox'; box.checked = t.done; box.onchange = () => change((x) => { x.tasks[i].done = box.checked; });
    label.append(box, ` ${t.text}`); li.append(label);
    return li;
  }));
  $('count').textContent = w.count(open(state.tasks));
}

$('start').onclick = () => change((x) => {
  const now = Date.now(), s = x.session;
  if (!s) x.session = { end: now + x.length };
  else x.session = s.end ? { rest: left(s, now) } : { end: now + s.rest };
});
$('more').onclick = () => change((x) => { const s = x.session; if (!s) x.length += 5 * 60_000; else if (s.end) s.end += 5 * 60_000; else s.rest += 5 * 60_000; });
$('reset').onclick = () => change((x) => { x.session = null; x.length = 25 * 60_000; });
$('language').onclick = () => change((x) => { x.language = x.language === 'en' ? 'de' : 'en'; });
$('add').onsubmit = (e) => { e.preventDefault(); const text = $('task').value.trim(); if (text) change((x) => x.tasks.push({ text, done: false })); e.target.reset(); };

setInterval(redraw, 1000);
fetch('/quotes.json').then((r) => r.json()).then((q) => { quotes = q; redraw(); });
redraw();
