// Data values known to break accessibility, and which fields they apply to.
// A field's use comes from the taint render: where its marker showed up
// (name of a control, alt, img src, href, id reference, heading, label, text).
//
// Field risks set a value on fields; endpoint risks change a whole answer.
// Each risk is one render per route with the value on every applicable field.

const LONG = `${'Lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(5).trim()} ${'W'.repeat(60)}`;

export const RISKS = {
  'image-description': { label: 'missing image description', uses: ['img-src', 'alt'], value: (use) => (use === 'alt' ? '' : null) },
  'empty-name': { label: 'empty name', uses: ['name'], text: true, value: () => '' },
  'ambiguous-links': { label: 'ambiguous links', uses: ['name'], repeated: true, text: true, value: () => 'View' },
  'repeated-ids': { label: 'repeated ids', uses: ['id'], value: () => 'wrkr-dup' },
  'visual-only': { label: 'value shown only visually', uses: ['visual'], value: (use, field) => field.max },
  'long-text': { label: 'long text', uses: ['name', 'text', 'heading', 'label'], text: true, value: () => LONG },
  'empty-list': { label: 'empty list', endpoint: 'list' },
  'error': { label: 'error state', endpoint: 'any' },
};
export const FIELD_RISKS = Object.keys(RISKS).filter((r) => !RISKS[r].endpoint);
export const ENDPOINT_RISKS = Object.keys(RISKS).filter((r) => RISKS[r].endpoint);

// Checks run on a risk render: the data-dependent ones (keyboard, pointer and
// layers are structure, checked on the base render).
export const RISK_CHECKS = ['axe', 'dom', 'same-name-links', 'contrast-pixels', 'reflow', 'text-spacing', 'language'];

// Applicable (component, risk, field) pairs from a route's field map.
// uses: [{ endpoint, path, cmp, use, repeated }]; rec: the recorded answers.
export function applicable(uses, rec) {
  const out = [];
  const seen = new Set();
  const add = (p) => { const k = `${p.cmp}|${p.risk}|${p.field}`; if (!seen.has(k)) { seen.add(k); out.push(p); } };
  for (const u of uses) {
    for (const risk of FIELD_RISKS) {
      const r = RISKS[risk];
      if (!r.uses.includes(u.use)) continue;
      if (r.repeated && !u.repeated) continue;
      // A risky value keeps the field's type: text values go to text fields
      // (a date or number given words is a type error the app need not survive).
      if (r.text && u.kind && u.kind !== 'text') continue;
      add({ cmp: u.cmp, risk, field: `${u.endpoint} ${u.path}`, endpoint: u.endpoint, path: u.path, use: u.use, value: r.value(u.use, u) });
    }
  }
  const feeds = new Map();
  for (const u of uses) (feeds.get(u.endpoint) ?? feeds.set(u.endpoint, new Set()).get(u.endpoint)).add(u.cmp);
  for (const [endpoint, cmps] of feeds) {
    for (const cmp of cmps) {
      if (rec[endpoint]?.list) add({ cmp, risk: 'empty-list', field: endpoint, endpoint });
      add({ cmp, risk: 'error', field: endpoint, endpoint });
    }
  }
  return out;
}

// The world config for one risk render on a route: every applicable field set.
export function riskConfig(risk, pairs) {
  const mine = pairs.filter((p) => p.risk === risk);
  if (RISKS[risk].endpoint) {
    const answer = {};
    for (const p of mine) answer[p.endpoint] = risk === 'error' ? { status: 500 } : { empty: true };
    return { answer };
  }
  const set = {};
  for (const p of mine) (set[p.endpoint] ??= {})[p.path] = { value: p.value };
  return { set };
}
