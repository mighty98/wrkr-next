// The world verify cases, one per stack, each a git repository with `main` and a branch whose one commit plants a
// regression, plus the fixed world plan that stands in for the AI author when measuring the engine (no model calls).
//
//   shop   Node + postgres (knex migrations) + an outside rates API      euro sign; divides by the rate (wrong)
//   park   Go (stdlib net/http) + an outside tariff API                   "simpler rounding"; floors hours (wrong)
//   quote  Python (Flask, requests) + an outside carrier rate API         "per started kilo"; rounds down (wrong)
//
// `node world-cases.mjs <case> <dir>` makes one there.
import { cpSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeWorldShop } from './world-shop-repo.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

function makeRepo(src, dir, branch, file, text, subject) {
  mkdirSync(dir, { recursive: true });
  cpSync(src, dir, { recursive: true });
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=wrkr test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'Service');
  git('checkout', '-q', '-b', branch);
  writeFileSync(join(dir, file), text);
  git('commit', '-q', '-am', subject);
  return { dir, base: 'main', head: git('rev-parse', 'HEAD') };
}

export const CASES = {
  shop: {
    stack: 'Node + postgres',
    make: (dir) => makeWorldShop(dir),
    plan: {
      env: {},
      outside: [{ authority: 'api.rates.example.com:443', responses: [{ method: 'GET', path: '/v1/rates', status: 200, body: { base: 'USD', quote: 'EUR', rate: 0.92 } }] }],
      data: [{ engine: 'postgres', tables: [{ name: 'products', rows: [{ sku: 'MUG-1', name: 'Mug', price_cents: 1250 }, { sku: 'TEE-2', name: 'T-shirt', price_cents: 2000 }] }] }],
      requests: [
        { method: 'GET', path: '/products/MUG-1', why: 'one product, the price the change formats' },
        { method: 'GET', path: '/products', why: 'the list uses the same conversion' },
        { method: 'GET', path: '/products/NOPE', why: 'an unknown product is still a 404' },
      ],
    },
    broken: ['GET /products/MUG-1', 'GET /products'],
  },
  park: {
    stack: 'Go',
    make: (dir) => makeRepo(here('./world-park'), dir, 'simpler-rounding', 'fee.go',
      'package main\n\n// fee charges by the hour, up to the daily cap.\nfunc fee(minutes int, t tariff) int {\n\tcents := minutes / 60 * t.CentsPerHour\n\tif t.DailyCap > 0 && cents > t.DailyCap {\n\t\tcents = t.DailyCap\n\t}\n\treturn cents\n}\n',
      'Simpler hour rounding'),
    plan: {
      env: {},
      outside: [{ authority: 'api.tariffs.example.com:443', responses: [{ method: 'GET', path: '/v1/tariffs/central', status: 200, body: { zone: 'central', cents_per_hour: 250, daily_cap_cents: 1800 } }] }],
      data: [],
      requests: [
        { method: 'GET', path: '/quote?minutes=90', why: 'a stay of an hour and a half: two started hours' },
        { method: 'GET', path: '/quote?minutes=600', why: 'a long stay hits the daily cap' },
        { method: 'GET', path: '/quote?minutes=x', why: 'bad input is still a 400' },
      ],
    },
    broken: ['GET /quote?minutes=90'],
  },
  quote: {
    stack: 'Python (Flask)',
    make: (dir) => makeRepo(here('./world-quote'), dir, 'per-kilo', 'pricing.py',
      'def parcel_cents(kg, rates):\n    """A base fee plus a fee per half kilo."""\n    steps = int(kg * 2)\n    return rates["base_cents"] + steps * rates["per_half_kg_cents"]\n',
      'Price per half kilo'),
    plan: {
      env: {},
      outside: [{ authority: 'api.carrier.example.com:443', responses: [{ method: 'GET', path: '/v2/rates', status: 200, body: { base_cents: 400, per_half_kg_cents: 150 } }] }],
      data: [],
      requests: [
        { method: 'GET', path: '/quote?kg=1.2&to=de', why: 'a parcel between steps: three started half kilos' },
        { method: 'GET', path: '/quote?kg=2&to=fr', why: 'an exact step prices the same' },
        { method: 'GET', path: '/quote?kg=x&to=de', why: 'bad input is still a 400' },
      ],
    },
    broken: ['GET /quote?kg=1.2&to=de'],
  },
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) console.log(JSON.stringify(CASES[process.argv[2]].make(process.argv[3])));
