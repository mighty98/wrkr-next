// `import { rate } from '/loan.js'`: found in the folder that is given out as the root, and only there.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';

const LOAN = 'export function rate() { return 4; }\n', PAGE = "import { rate } from '/loan.js';\nexport function show() { return rate(); }\n";
/** Which file the call in `from` reaches. */
async function reaches(files, from) {
  const g = await openGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  return g.inFile(from).refs.filter((x) => x.to.name === 'rate' && x.call).map((x) => x.to.path);
}

const GIVEN = {
  "express.static('public')": "const express = require('express');\nexpress().use(express.static('public'));\n",
  'a path put together': "import express from 'express';\nimport path from 'node:path';\nimport { fileURLToPath } from 'node:url';\nconst here = path.dirname(fileURLToPath(import.meta.url));\nconst PUBLIC = path.join(here, '..', 'public');\nexpress().use(express.static(PUBLIC));\n",
  '__dirname in a template': "import { static as give } from 'express';\nimport express from 'express';\nexpress().use(give(`${__dirname}/../public`));\n",
  'a url beside the file': "import sirv from 'sirv';\nimport { fileURLToPath } from 'url';\nexport const files = sirv(fileURLToPath(new URL('../public', import.meta.url)));\n",
  'hono, by key': "import { serveStatic } from '@hono/node-server/serve-static';\nexport const files = serveStatic({ root: './public' });\n",
  'fastify, handed on': "import fastify from 'fastify';\nimport give from '@fastify/static';\nimport { join } from 'path';\nfastify().register(give, { root: join(import.meta.dirname, '../public') });\n",
};
for (const [what, server] of Object.entries(GIVEN)) test(what, async () => {
  assert.deepEqual(await reaches({ 'package.json': '{}', 'src/server.js': server, 'public/page.js': PAGE, 'public/loan.js': LOAN, 'other/loan.js': LOAN }, 'public/page.js'), ['public/loan.js']);
});

test('a folder under an address of its own', async () => {
  const files = { 'server.js': "import express from 'express';\nconst app = express();\napp.use('/assets', express.static('web'));\n", 'web/loan.js': LOAN, 'web/page.js': PAGE.replace('/loan.js', '/assets/loan.js') };
  assert.deepEqual(await reaches(files, 'web/page.js'), ['web/loan.js']);
  assert.deepEqual(await reaches({ ...files, 'web/page.js': PAGE }, 'web/page.js'), []);
});

test('a Vite project: public/, and the folder of the package', async () => {
  const pkg = '{ "devDependencies": { "vite": "5" } }';
  assert.deepEqual(await reaches({ 'app/package.json': pkg, 'app/src/page.ts': PAGE, 'app/public/loan.js': LOAN }, 'app/src/page.ts'), ['app/public/loan.js']);
  assert.deepEqual(await reaches({ 'app/package.json': pkg, 'app/src/page.ts': PAGE.replace('/loan.js', '/src/loan.js'), 'app/src/loan.ts': LOAN }, 'app/src/page.ts'), ['app/src/loan.ts']);
});

test('the folder of the page that loads it', async () => {
  const files = { 'site/index.html': '<script type="module" src="/page.js"></script>', 'site/page.js': PAGE, 'site/loan.js': LOAN };
  assert.deepEqual(await reaches(files, 'site/page.js'), ['site/loan.js']);
  assert.deepEqual(await reaches({ ...files, 'site/index.html': "<script type='module'>import { show } from './page.js'; show();</script>" }, 'site/page.js'), ['site/loan.js']);
});

test('nobody gives the folder out: nothing is said', async () => {
  assert.deepEqual(await reaches({ 'package.json': '{}', 'public/page.js': PAGE, 'public/loan.js': LOAN }, 'public/page.js'), []);
  assert.deepEqual(await reaches({ 'site/index.html': '<!-- <script type="module" src="/page.js"></script> --><script src="/page.js"></script>', 'site/page.js': PAGE, 'site/loan.js': LOAN }, 'site/page.js'), []);
  // two servers that give out two files under one address
  assert.deepEqual(await reaches({ 'a.js': "import express from 'express';\nexpress().use(express.static('web'));\nexpress().use(express.static('web/new'));\n", 'web/loan.js': LOAN, 'web/new/loan.js': LOAN, 'web/new/page.js': PAGE }, 'web/new/page.js'), []);
});
