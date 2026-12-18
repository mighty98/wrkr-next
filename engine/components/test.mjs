// Component coverage: the parts that need no browser.
//   node engine/components/test.mjs
import assert from 'node:assert/strict';
import { patternOf, TemplateQueue } from '../../cli/templates.js';
import { taintPlan, usesOf } from './taint.js';
import { applicable, riskConfig } from './risks.js';
import { sourceInventory } from './inventory-source.js';
import { endpointOf } from './world.js';
import { shapeOf } from '../flows/reveal.js';
import { locateSite, locateIn } from './site.js';
import { coverage } from './report.mjs';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok ${name}`); };

t('patterns', () => {
  assert.equal(patternOf('https://a.com/products/123'), '/products/:id');
  assert.equal(patternOf('https://a.com/products/red-poster-2?x=1&a=2'), '/products/:slug?a&x');
  assert.equal(patternOf('https://a.com/demo/#/orders/7'), '/demo/#/orders/:id');
  assert.equal(patternOf('https://a.com/about'), '/about');
  assert.equal(patternOf('https://a.com/u/3fa85f64-5717-4562-b3fc-2c963f66afa6'), '/u/:id');
});

t('template queue spreads the budget', () => {
  const q = new TemplateQueue({ perTemplate: 2 });
  for (let i = 1; i <= 50; i++) q.add(`https://a.com/products/${i}`);
  q.add('https://a.com/about');
  q.add('https://a.com/cart');
  const order = [q.next(), q.next(), q.next(), q.next()];
  assert.deepEqual(order.slice(0, 3), ['https://a.com/products/1', 'https://a.com/about', 'https://a.com/cart']);
  assert.equal(order[3], 'https://a.com/products/50');
  assert.equal(q.next(), null);
  const nc = q.notChecked();
  assert.equal(nc.length, 48);
  assert.equal(nc[0].sameAs, 'https://a.com/products/1');
  // A second structure under one pattern opens more of it.
  q.checked('https://a.com/products/1', 'A');
  q.checked(order[3], 'B');
  assert.match(q.next(), /products\/\d+/);
});

t('endpoints', () => {
  assert.equal(endpointOf('get', 'https://api.x/products/12?x=1'), 'GET /products/:id');
  assert.equal(endpointOf('GET', 'https://api.x/reviews'), 'GET /reviews');
});

const rec = {
  'GET /reviews': { list: true, leaves: {
    '[].id': { type: 'number', n: 25, samples: [1, 2] },
    '[].product_id': { type: 'number', n: 25, samples: [3] },
    '[].comment': { type: 'string', n: 25, samples: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] },
    '[].status': { type: 'string', n: 25, samples: ['pending', 'accepted'] },
    '[].rating': { type: 'number', n: 25, samples: [1, 5, 3] },
    '[].date': { type: 'string', n: 25, samples: ['2024-01-02T00:00:00Z'] },
    '[].avatar': { type: 'string', n: 25, samples: ['https://x/a.jpg'] },
    '[].total': { type: 'number', n: 25, samples: [12.5, 99] },
  } },
};

t('taint plan', () => {
  const p = taintPlan(rec);
  const kinds = Object.fromEntries(p.fields.map((f) => [f.path, f.kind]));
  assert.deepEqual(kinds, { '[].comment': 'text', '[].date': 'date', '[].avatar': 'url', '[].total': 'num' });
  assert.deepEqual(p.small, [{ endpoint: 'GET /reviews', path: '[].rating', max: 5 }]);
  assert.deepEqual(p.skipped.map((s) => s.why).sort(), ['code (few distinct values)', 'reference', 'reference']);
});

t('uses and applicable risks', () => {
  const p = taintPlan(rec);
  const comment = p.fields.find((f) => f.path === '[].comment');
  const avatar = p.fields.find((f) => f.path === '[].avatar');
  const hits = [
    { kind: 'text', k: comment.k, use: 'name', cmp: 'src/R.tsx#Row', inst: 1, repeated: true },
    { kind: 'text', k: comment.k, use: 'name', cmp: 'src/R.tsx#Row', inst: 2, repeated: true },
    { kind: 'text', k: avatar.k, use: 'img-src', cmp: 'src/A.tsx#Avatar', inst: 3, repeated: false },
  ];
  const uses = usesOf(hits, p);
  assert.equal(uses.find((u) => u.path === '[].comment').instances, 2);
  const pairs = applicable(uses, rec);
  const of = (cmp) => pairs.filter((x) => x.cmp === cmp).map((x) => x.risk).sort();
  assert.deepEqual(of('src/R.tsx#Row'), ['ambiguous-links', 'empty-list', 'empty-name', 'error', 'long-text']);
  assert.deepEqual(of('src/A.tsx#Avatar'), ['empty-list', 'error', 'image-description']);
  assert.deepEqual(riskConfig('image-description', pairs), { set: { 'GET /reviews': { '[].avatar': { value: null } } } });
  assert.deepEqual(riskConfig('empty-list', pairs), { answer: { 'GET /reviews': { empty: true } } });
});

t('source inventory', () => {
  const files = new Map([
    ['src/reviews/StarRatingField.tsx', "const StarRatingField = (props: OwnProps) => {\n  const record = useRecordContext(props);\n  return <Box>{Array(record.rating).fill(true).map(() => <Icon />)}</Box>;\n};\nexport default StarRatingField;\n"],
    ['src/util.ts', 'export const Foo = () => 1;'],
    ['src/List.tsx', "export const ReviewList = () => (\n  <List><TextField source=\"comment\" /></List>\n);\nconst helper = (x) => x;\nfunction Aside({ open }) { return <div>{open}</div>; }\n"],
  ]);
  const inv = sourceInventory(files);
  assert.deepEqual(inv.map((c) => c.key), ['src/reviews/StarRatingField.tsx#StarRatingField', 'src/List.tsx#ReviewList', 'src/List.tsx#Aside']);
  assert.ok(inv[0].inputs.includes('record.rating'));
  assert.ok(inv[1].inputs.includes('source comment'));
  assert.ok(inv[2].inputs.includes('prop open'));
});

t('subtree shape ignores words', () => {
  assert.equal(shapeOf('- link "Poster A":\n  - img\n  - /url: #/products/1'), shapeOf('- link "Poster B":\n  - img\n  - /url: #/products/2'));
});

t('site: the deepest tag of the owner, told apart by props', () => {
  const src = [
    'import x from "y";',
    'export const OrderShow = () => (',
    '  <Card>',
    '    <CardContent>',
    '      <TextField source="reference" />',
    '      <TextField',
    '        source="customer.name"',
    '        label={"Name"}',
    '      />',
    '      <div className="totals">{x}</div>',
    '    </CardContent>',
    '  </Card>',
    ');',
    'const Other = () => <TextField source="customer.name" />;',
  ].join('\n');
  // Outermost first; library internals (Paper, Typography, span) are not in the owner.
  const path = [{ n: 'Card', p: {} }, { n: 'Paper', p: {} }, { h: 'div', p: {} }, { n: 'CardContent', p: {} }, { n: 'TextFieldImpl', p: { source: 'customer.name', label: 'Name' } }, { n: 'Typography', p: {} }, { h: 'span', p: {} }];
  assert.deepEqual(locateSite(src, 2, path), { how: 'jsx', line: 6, tag: 'TextField', depth: 2 });
  // A host element counts only when its props match; two uses with nothing to tell them apart: candidates.
  assert.deepEqual(locateSite(src, 2, [{ n: 'Card', p: {} }, { h: 'div', p: {} }]), { how: 'jsx', line: 3, tag: 'Card', depth: 1 });
  assert.deepEqual(locateSite(src, 2, [{ n: 'Card', p: {} }, { h: 'div', p: { className: 'totals' } }]), { how: 'jsx', line: 10, tag: 'div', depth: 0 });
  assert.deepEqual(locateSite(src, 2, [{ n: 'TextField', p: {} }]), { how: 'jsx', line: 5, tag: 'TextField', depth: 0, candidates: [5, 6] });
  assert.deepEqual(locateSite(src, 2, [{ n: 'Paper', p: {} }]), { how: 'component', line: 2 });
});

t('site: aliased imports, and children written by an outer component', () => {
  const card = ['const CardWithIcon = ({ children }) => (', '  <Card>', '    <Typography>{title}</Typography>', '    {children}', '  </Card>', ');'].join('\n');
  const outer = ['import { Link as RaLink } from "react-admin";', 'const NewCustomers = () => (', '  <CardWithIcon title="x">', '    <List>', '      <RaLink to="/c">', '        <Avatar />', '      </RaLink>', '    </List>', '  </CardWithIcon>', ');'].join('\n');
  const files = { 'Card.tsx': card, 'New.tsx': outer };
  const declared = { 'Card.tsx#CardWithIcon': { file: 'Card.tsx', line: 1 }, 'New.tsx#NewCustomers': { file: 'New.tsx', line: 2 } };
  // The avatar's link: under CardWithIcon in the fiber tree, written in NewCustomers.
  const inner = [{ n: 'Card', p: {} }, { n: 'Paper', p: {} }, { n: 'List', p: {} }, { n: 'Link', p: { to: '/c' } }, { h: 'a', p: { href: '#/c' } }];
  const segments = [{ owner: 'Card.tsx#CardWithIcon', path: inner }, { owner: 'New.tsx#NewCustomers', path: [{ n: 'CardWithIcon', p: { title: 'x' } }, ...inner] }];
  assert.deepEqual(locateIn(segments, declared, (f) => files[f]), { file: 'New.tsx', how: 'jsx', line: 5, tag: 'RaLink', depth: 1 });
  // Two components both named Link: the props tell them apart (a template value too); a tag
  // above the match (the Typography around the links) is not taken for library internals below it.
  const details = ['import { Link as RaLink } from "react-admin";', 'import { Link, Typography } from "@mui/material";', 'const Details = () => (', '  <Typography>', '    <RaLink to={`/customers/${record?.id}`}>{name}</RaLink>', '    <Link href={`mailto:${record?.email}`}>{email}</Link>', '  </Typography>', ');'].join('\n');
  assert.deepEqual(locateSite(details, 3, [{ n: 'Typography', p: {} }, { h: 'p', p: {} }, { n: 'Link', p: { to: '/customers/7' } }, { n: 'Link', p: {} }, { n: 'Typography', p: {} }, { h: 'a', p: { href: '#/customers/7' } }]), { how: 'jsx', line: 5, tag: 'RaLink', depth: 3 });
  // The card's own title stays in the card (a tie goes to the innermost).
  const title = [{ n: 'Card', p: {} }, { n: 'Typography', p: {} }, { h: 'p', p: {} }];
  assert.deepEqual(locateIn([{ owner: 'Card.tsx#CardWithIcon', path: title }, { owner: 'New.tsx#NewCustomers', path: [{ n: 'CardWithIcon', p: {} }, ...title] }], declared, (f) => files[f]), { file: 'Card.tsx', how: 'jsx', line: 3, tag: 'Typography', depth: 1 });
});

t('reached: a component that only renders others counts as reached, without a row', () => {
  // GridList renders LoadedGridList, which owns the elements; GridList owns none.
  const run = {
    app: 'x', sourceInventory: [{ key: 'src/G.tsx#GridList' }, { key: 'src/G.tsx#LoadedGridList' }, { key: 'src/C.tsx#ProductCreate' }],
    routes: [{ route: '#/products', instances: { 'src/G.tsx#LoadedGridList': 1 }, files: { 'src/G.tsx#GridList': { file: 'src/G.tsx', line: 13 }, 'src/G.tsx#LoadedGridList': { file: 'src/G.tsx', line: 54 } }, renders: [] }],
  };
  const cov = coverage(run);
  assert.deepEqual(cov.rows.map((r) => r.component), ['src/G.tsx#LoadedGridList']);
  assert.equal(cov.totals.sourceReached, 2);
  assert.equal(cov.totals.sourceOwning, 1);
  assert.deepEqual(cov.notReached, ['src/C.tsx#ProductCreate']);
});

console.log(`${n} ok`);
