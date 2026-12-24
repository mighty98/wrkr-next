// Where a value comes from: requests, settings, records, text, through callers and pieces.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';

/** The ends of an argument, on the line that has `part` in it. */
const asker = async (files) => {
  const g = await openGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  return (path, part, call, arg = 0, field = null) => g.origins({ path, line: files[path].split('\n').findIndex((l) => l.includes(part)) + 1, call, arg, field })?.map((x) => [x.kind, x.part, x.kind === 'written' ? null : x.name, x.why].filter(Boolean).join(' ')).sort() ?? null;
};

test('a request, through a wrapper, a list that is filled and a text put together', async () => {
  const ask = await asker({
    'app.js': `const express = require('express'), { run } = require('./run');
const app = express();
app.post('/x', (req, res) => {
  const all = [];
  for (const id of req.body.ids) all.push(id);
  run('ls ' + req.query.dir, { all });
  res.redirect(req.get('back') || '/');
});
`,
    'run.js': `const cp = require('child_process');
exports.run = (line, more) => {
  cp.exec(\`nice \${line}\`);
  cp.spawn(more.all);
};
`,
  });
  assert.deepEqual(await ask('run.js', 'cp.exec', 'exec'), ['request query dir', 'written']);
  assert.deepEqual(await ask('run.js', 'cp.spawn', 'spawn'), ['request body ids']);
  assert.equal(await ask('run.js', 'cp.spawn', 'gone'), null);
});

test('settings with what stands in for them, records, and a client left with everybody', async () => {
  const ask = await asker({
    'db.ts': `import { PrismaClient } from '@prisma/client';
const kept = globalThis as unknown as { db?: PrismaClient };
export const db = kept.db ?? new PrismaClient();
kept.db = db;
`,
    'use.ts': `import { db } from './db';
import jwt from 'jsonwebtoken';
export async function go(id: string) {
  const user = await db.user.findUnique({ where: { id: 'a' } });
  jwt.sign({ name: user.profile.name.trim() }, process.env.KEY ?? 'for-tests');
  other(id);
}
`,
  });
  assert.deepEqual(await ask('use.ts', 'jwt.sign', 'sign', 1), ['setting KEY', 'written']);
  assert.deepEqual(await ask('use.ts', 'jwt.sign', 'sign', 0, 'name'), ['stored name']);
  assert.deepEqual(await ask('use.ts', 'other(id)', 'other'), ['unknown who calls go']);
});

test('Python: a view another file hands on, a body of a model, what another server answers', async () => {
  const ask = await asker({
    'urls.py': "from django.urls import path\nfrom . import views\nurlpatterns = [path('a/<int:pk>/', views.show)]\n",
    'views.py': 'from .inner import show\n',
    'inner.py': 'def show(request, pk):\n    save(request.POST.get("name"))\n',
    'api.py': `from fastapi import FastAPI, Depends
from pydantic import BaseModel
import httpx, os
app = FastAPI()
class Order(BaseModel):
    note: str
def key():
    return os.getenv("KEY", "none")
@app.post("/o/{at}")
def add(at: int, order: Order, by: str = Depends(key)):
    store(order.note)
    store2(by, at)
    store3(httpx.get("http://a").json()["left"])
`,
  });
  assert.deepEqual(await ask('inner.py', 'save(', 'save'), ['request form name']);
  assert.deepEqual(await ask('api.py', 'store(', 'store'), ['request body note']);
  assert.deepEqual(await ask('api.py', 'store2(', 'store2'), ['setting KEY', 'written']);
  assert.deepEqual(await ask('api.py', 'store2(', 'store2', 1), ['request param at']);
  assert.deepEqual(await ask('api.py', 'store3(', 'store3'), ['reply left']);
});

test('Java: notes at parameters and fields, a servlet, a record of a database', async () => {
  const ask = await asker({
    'a/Hook.java': 'package a;\nimport jakarta.persistence.Entity;\n@Entity\nclass Hook { private String url; String getUrl() { return url; } }\n',
    'a/Api.java': `package a;
import org.springframework.web.bind.annotation.*;
import org.springframework.beans.factory.annotation.Value;
import jakarta.servlet.http.HttpServletRequest;
@RestController
class Api {
  @Value("\${mail.key:none}") private String key;
  @PostMapping("/x") void go(@RequestParam("to") String where, HttpServletRequest req, Hook hook) {
    one(where); two(key); three(req.getHeader("X-By")); four(hook.getUrl());
  }
}
`,
  });
  assert.deepEqual(await ask('a/Api.java', 'one(', 'one'), ['request query to']);
  assert.deepEqual(await ask('a/Api.java', 'one(', 'two'), ['setting mail.key', 'written']);
  assert.deepEqual(await ask('a/Api.java', 'one(', 'three'), ['request header X-By']);
  assert.deepEqual(await ask('a/Api.java', 'one(', 'four'), ['stored url']);
});
