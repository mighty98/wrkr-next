// Seeding an app that keeps its data on the device (Actual: a budget in the browser's
// IndexedDB). Its item pages, /accounts/:id, have nothing to show until its user adds an
// item, and no answer the engine serves adds one: the data never crosses the network.
//
// So one item of each list is added the user's way, once: on the list page each control is
// acted on in turn; when a dialog or form shows, its empty fields are filled with simple
// valid values and its controls tried; up to four steps. The first path after which the page
// is at, or links to, an item page is kept. No words are looked for: what counts is the
// effect, a link to the item's page.
//
// What the device then holds (localStorage and every IndexedDB database) is copied out once
// and written back before every render, on a blank page of the app's origin.

// (The dialog in front, if one is: what a step acts on.)
const SCOPE = `[...document.querySelectorAll('[role=dialog],[role=alertdialog],dialog[open],[aria-modal=true]')].filter((d) => d.getClientRects().length).pop()`;

export const controlsIn = (page) => page.evaluate((scope) => {
  const dlg = eval(scope); const root = dlg ?? document.body;
  const els = [...root.querySelectorAll('button,[role=button],a[href],[role=menuitem],[role=tab]')].filter((e) => e.getClientRects().length && !e.disabled && e.getAttribute('aria-disabled') !== 'true');
  const fields = [...root.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]),textarea')].filter((e) => e.getClientRects().length && !e.disabled && !e.readOnly);
  return { inDialog: !!dlg, fields: fields.length, names: [...new Set(els.map((e) => (e.getAttribute('aria-label') || e.innerText || '').trim().replace(/\s+/g, ' ')).filter((n) => n && n.length <= 40))] };
}, SCOPE).catch(() => ({ inDialog: false, fields: 0, names: [] }));

async function clickNamed(page, name) {
  const dlg = page.locator('[role=dialog],[role=alertdialog],dialog[open],[aria-modal=true]').last();
  const scope = (await dlg.count().catch(() => 0)) ? dlg : page.locator('body');
  const el = scope.getByRole('button', { name, exact: true }).or(scope.getByRole('link', { name, exact: true })).or(scope.getByRole('menuitem', { name, exact: true })).or(scope.getByRole('tab', { name, exact: true })).first();
  await el.click({ timeout: 3000 });
  await page.waitForTimeout(700);
}

// (The simplest value each field's type takes, as forms.js valueFor; a text is "Sample 1".)
const fillShown = (page) => page.evaluate((scope) => {
  const root = eval(scope) ?? document.body; let n = 0;
  for (const e of root.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]),textarea')) {
    if (!e.getClientRects().length || e.disabled || e.readOnly || e.value) continue;
    const t = e.type;
    const v = t === 'number' || t === 'range' ? String(e.min && Number(e.min) > 1 ? e.min : 1) : t === 'email' ? 'sample@example.test' : t === 'url' ? 'https://example.test' : t === 'date' ? '2026-01-15' : t === 'time' ? '10:00' : t === 'datetime-local' ? '2026-01-15T10:00' : t === 'tel' ? '5550100' : t === 'color' ? '#3b82f6' : t === 'password' ? 'Sample-pass-1' : 'Sample 1';
    const proto = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(e, v);
    e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); n++;
  }
  return n;
}, SCOPE).catch(() => 0);

export async function runPath(page, path) {
  for (const step of path) { if (step === '#fill') await fillShown(page); else await clickNamed(page, step); }
}

// openList(): a fresh render at the list page, { page, close }. isItem(page): at or linking to
// an item page. Paths breadth one, deepest first, within the deadline.
export async function addOne(openList, isItem, { deadline, log = () => {} }) {
  const first = await openList(); const start = await controlsIn(first.page); await first.close();
  for (const name of start.names.slice(0, 20)) {
    const queue = [[name]];
    while (queue.length) {
      if (Date.now() > deadline) return null;
      const path = queue.shift();
      const o = await openList();
      try {
        await runPath(o.page, path);
        if (await isItem(o.page)) { log(`seed: ${path.join(' > ')}`); return path; }
        if (path.length >= 5) continue;
        const c = await controlsIn(o.page);
        if (!c.inDialog && path.length > 1) continue;
        if (c.fields && path[path.length - 1] !== '#fill') queue.unshift([...path, '#fill']);
        else if (c.inDialog) for (const n of c.names.slice(0, 6).reverse()) queue.unshift([...path, n]);
      } catch { /* the control isn't there to act on */ } finally { await o.close(); }
    }
  }
  return null;
}

// What the device holds: localStorage and every IndexedDB database, store by store.
export const dumpDevice = (page) => page.evaluate(async () => {
  const out = { ls: { ...localStorage }, dbs: [] };
  for (const { name, version } of await indexedDB.databases()) {
    const db = await new Promise((res, rej) => { const q = indexedDB.open(name); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    const stores = [];
    for (const s of db.objectStoreNames) {
      const st = db.transaction(s, 'readonly').objectStore(s);
      const keys = await new Promise((res) => { const q = st.getAllKeys(); q.onsuccess = () => res(q.result); });
      // (Binary values, a database file's pages, kept as text so the copy can be cached.)
      const enc = (v) => { if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) { const u = new Uint8Array(v instanceof ArrayBuffer ? v : v.buffer, v.byteOffset ?? 0, v.byteLength); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return { __sm_bin: btoa(s), view: v instanceof ArrayBuffer ? 'ArrayBuffer' : v.constructor.name }; } if (Array.isArray(v)) return v.map(enc); if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) { const o = {}; for (const k of Object.keys(v)) o[k] = enc(v[k]); return o; } return v; };
      const vals = (await new Promise((res) => { const q = st.getAll(); q.onsuccess = () => res(q.result); })).map(enc);
      stores.push({ name: s, keyPath: st.keyPath, autoIncrement: st.autoIncrement, indexes: [...st.indexNames].map((i) => { const x = st.index(i); return { name: i, keyPath: x.keyPath, unique: x.unique, multiEntry: x.multiEntry }; }), keys, vals });
    }
    db.close();
    out.dbs.push({ name, version, stores });
  }
  return out;
});

export const restoreDevice = (page, d) => page.evaluate(async (d) => {
  const dec = (v) => { if (v && typeof v === 'object' && typeof v.__sm_bin === 'string') { const s = atob(v.__sm_bin); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return v.view === 'ArrayBuffer' ? u.buffer : v.view === 'Uint8Array' ? u : new (globalThis[v.view] ?? Uint8Array)(u.buffer); } if (Array.isArray(v)) return v.map(dec); if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = dec(v[k]); return o; } return v; };
  for (const db of d.dbs) for (const s of db.stores) s.vals = s.vals.map(dec);
  for (const [k, v] of Object.entries(d.ls)) localStorage.setItem(k, v);
  for (const db of d.dbs) {
    await new Promise((res, rej) => {
      const q = indexedDB.open(db.name, db.version);
      q.onupgradeneeded = () => { const x = q.result; for (const s of db.stores) { if (x.objectStoreNames.contains(s.name)) continue; const st = x.createObjectStore(s.name, { keyPath: s.keyPath ?? undefined, autoIncrement: s.autoIncrement }); for (const i of s.indexes) st.createIndex(i.name, i.keyPath, { unique: i.unique, multiEntry: i.multiEntry }); } };
      q.onsuccess = () => { const x = q.result; const names = db.stores.map((s) => s.name); if (!names.length) { x.close(); return res(); } const tx = x.transaction(names, 'readwrite'); for (const s of db.stores) { const st = tx.objectStore(s.name); s.vals.forEach((v, i) => (s.keyPath == null ? st.put(v, s.keys[i]) : st.put(v))); } tx.oncomplete = () => { x.close(); res(); }; tx.onerror = () => rej(tx.error); };
      q.onerror = () => rej(q.error);
    });
  }
}, d);
