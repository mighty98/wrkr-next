import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectSurfaces, webGuiApiSurfaces, surfacesSummary } from './surfaces.js';

const write = (dir, name, body) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name), body); };
const pkgJSON = (dir, obj) => write(dir, 'package.json', JSON.stringify(obj, null, 2));

test('webGuiApiSurfaces: electron → gui; framework+dev → web; no cli/library here', () => {
  assert.deepEqual(webGuiApiSurfaces('/x', { name: 'app', main: 'main.js', dependencies: { electron: '^30' } }).map((s) => s.kind), ['gui']);
  assert.deepEqual(webGuiApiSurfaces('/x', { name: 'web', dependencies: { react: '^18' }, scripts: { dev: 'vite' } }).map((s) => s.kind), ['web']);
  assert.deepEqual(webGuiApiSurfaces('/x', { name: 'lib', bin: 'c.js', main: 'i.js' }).map((s) => s.kind), []); // cli/library come from the registry
});

test('detectSurfaces: a JS monorepo → cli, gui, web, library (ranked)', () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-surf-'));
  try {
    pkgJSON(root, { name: 'mono', private: true, workspaces: ['packages/*'] });
    pkgJSON(join(root, 'packages', 'cli'), { name: '@m/cli', bin: { bru: 'bin/bru.js' } });
    pkgJSON(join(root, 'packages', 'gui'), { name: '@m/gui', main: 'm.js', dependencies: { electron: '^30' } });
    pkgJSON(join(root, 'packages', 'web'), { name: '@m/web', dependencies: { vue: '^3' }, scripts: { dev: 'vite' } });
    pkgJSON(join(root, 'packages', 'lib'), { name: '@m/lib', main: 'i.js', exports: './i.js', scripts: { test: 'node --test' } });
    const kinds = detectSurfaces(root).map((s) => s.kind);
    for (const k of ['cli', 'gui', 'web', 'library']) assert.ok(kinds.includes(k), `${k} missing: ${kinds}`);
    const rank = (k) => ({ gui: 0, cli: 1, api: 2, web: 3, library: 4 })[k];
    for (let i = 1; i < kinds.length; i++) assert.ok(rank(kinds[i - 1]) <= rank(kinds[i]), `not ranked: ${kinds}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('detectSurfaces: a MIXED-ecosystem monorepo → surfaces from rust and go too', () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-surf-'));
  try {
    pkgJSON(root, { name: 'poly', private: true, workspaces: ['packages/*'] });
    pkgJSON(join(root, 'packages', 'jscli'), { name: 'jscli', bin: 'cli.js' });
    write(join(root, 'crates', 'rustcli'), 'Cargo.toml', '[package]\nname = "rustcli"\n');
    write(join(root, 'crates', 'rustcli', 'src'), 'main.rs', 'fn main(){}');
    write(join(root, 'services', 'gosvc'), 'go.mod', 'module example.com/gosvc\n');
    write(join(root, 'services', 'gosvc'), 'lib.go', 'package gosvc\n');
    const surf = detectSurfaces(root);
    const ecos = new Set(surf.map((s) => s.ecosystem));
    assert.ok(ecos.has('node') && ecos.has('rust') && ecos.has('go'), [...ecos].join(','));
    assert.ok(surf.some((s) => s.kind === 'cli' && s.ecosystem === 'rust'), 'rust cli');
    assert.ok(surf.some((s) => s.kind === 'library' && s.ecosystem === 'go'), 'go library');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('detectSurfaces: a single web app is one web surface', () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-surf-'));
  try {
    pkgJSON(root, { name: 'solo', dependencies: { vue: '^3' }, scripts: { dev: 'vite' } });
    assert.deepEqual(detectSurfaces(root).map((s) => s.kind), ['web']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('surfacesSummary: counts driven vs not, names non-node ecosystems', () => {
  const surfaces = [
    { kind: 'cli', ecosystem: 'rust', workspace: 'a' },
    { kind: 'library', ecosystem: 'go', workspace: 'b' },
    { kind: 'web', ecosystem: 'node', workspace: 'c' },
  ];
  const line = surfacesSummary(surfaces, ['web', 'api']);
  assert.match(line, /driven/);
  assert.match(line, /rust/);
  assert.match(line, /go/);
});
