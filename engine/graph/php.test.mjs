// The graph on PHP, one rule of the language (and of Laravel) at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeGraph } from './index.mjs';

async function graph(files) {
  const g = await codeGraph(Object.entries(files).map(([path, text]) => ({ path, text: `<?php\n${text}` })));
  assert.deepEqual(g.failed, []);
  return { ...g, from: (name) => [...new Set(g.refs.filter((r) => r.from.name === name).map((r) => r.to.name + (r.via ? '*' : '')))].sort() };
}

test('namespaces, use, groups, aliases, functions', async () => {
  const g = await graph({
    'm.php': 'namespace App\\Models;\nclass User { public Team $team; function __construct(string $n) {} }\nclass Team { function go() {} }\nfunction help(): Team { return new Team; }\n',
    'c.php': 'namespace App\\Http;\nuse App\\Models\\{User, Team as T};\nuse function App\\Models\\help;\nclass C { function a() { $u = new User("x"); $u->team->go(); (new T)->go(); } function b() { help()->go(); \\App\\Models\\help(); } }\nfunction help() {}\n',
  });
  assert.deepEqual(g.from('C.a'), ['Team.go', 'User']);
  assert.deepEqual(g.from('C.b'), ['Team.go', 'help']);
  assert.ok(g.refs.filter((r) => r.to.name === 'help').every((r) => r.to.path === 'm.php'));
});

test('self, static, parent, interfaces, traits, properties beside methods of the same name', async () => {
  const g = await graph({
    'a.php': 'interface Shape { function area(): int; }\nclass Sq implements Shape { function area(): int { return 1; } }\ntrait Logs { function log() { $this->write(); } }\nclass Base { function hi() { $this->low(); } function low() {} static function make(): static { return new static; } }\nclass Kid extends Base { use Logs; private Sq $repo; function hi() { parent::hi(); self::make()->repo(); $this->log(); $this->repo->area(); } function repo() {} function write() {} }\nfunction f(Shape $s) { $s->area(); Kid::make()->hi(); }\n',
  });
  assert.deepEqual(g.from('f'), ['Base.make', 'Kid.hi', 'Shape.area', 'Sq.area*']);
  assert.deepEqual(g.from('Kid.hi'), ['Base.hi', 'Base.make', 'Kid.repo', 'Logs.log', 'Sq.area']);
  assert.deepEqual(g.from('Logs.log'), ['Kid.write']);
});

test('types written in comments', async () => {
  const g = await graph({
    'a.php': 'class U { function go() {} /** @return U[] */ function all() {} }\n/** @property U $boss\n * @method U find(int $id) */\nclass R {\n  /** @var U[] */ private $list = [];\n  /** @param array<string, U> $m\n   * @param U|null $u */\n  function a($m, $u) { foreach ($m as $k => $v) { $v->go(); } $u->go(); }\n  function b() { foreach ($this->list as $x) $x->go(); $this->boss->go(); $this->find(1)->all()[0]->go(); }\n  function c($q) { /** @var U $z */ $z = $q->x(); $z->go(); }\n}\n',
  });
  assert.deepEqual(g.from('R.a'), ['U.go']);
  assert.deepEqual(g.from('R.b'), ['U.all', 'U.go']);
  assert.deepEqual(g.from('R.c'), ['U.go']);
});

test('closures, arrow functions, array functions, methods by name', async () => {
  const g = await graph({
    'a.php': 'class U { function go() { return $this; } }\nclass A {\n  /** @param U[] $l */\n  function a(array $l) { array_map(fn($m) => $m->go(), $l); usort($l, function ($x, $y) { return $x->go(); }); }\n  function b(U $u) { $f = function () use ($u) { return $u; }; $f()->go(); }\n  function c() { $h = [$this, "a"]; return [U::class, "go"]; }\n  function d($p) { $p->go(); }\n  function e() { $this->d(new U); $x = [new U]; $x[0]->go(); $y = $this->a(...); }\n}\n',
  });
  assert.deepEqual(g.from('A.a'), ['U.go']);
  assert.deepEqual(g.from('A.b'), ['U.go']);
  assert.deepEqual(g.from('A.c'), ['A.a', 'U.go']);
  assert.deepEqual(g.from('A.d'), ['U.go']);
  assert.deepEqual(g.from('A.e'), ['A.a', 'A.d', 'U.go']);
});

test('Laravel: queries, scopes, relations as properties, the container', async () => {
  const g = await graph({
    'a.php': 'use Illuminate\\Database\\Eloquent\\Model;\nclass Post extends Model { public function author() { return $this->belongsTo(User::class); } public function scopeLive($q) { return $q; } public function publish() {} }\nclass User extends Model { public function posts() { return $this->hasMany(Post::class); } public function ping() {} }\nclass Mailer { function send() {} }\nclass C {\n  function a() { User::where("a", 1)->first()->ping(); foreach (User::all() as $u) { $u->ping(); } }\n  function b(User $u) { foreach ($u->posts as $p) { $p->publish(); $p->author->ping(); } $u->posts()->live()->get()->each(fn($p) => $p->publish()); Post::live()->first()->publish(); }\n  function c() { app(Mailer::class)->send(); }\n}\n',
  });
  assert.deepEqual(g.from('C.a'), ['User.ping']);
  assert.deepEqual(g.from('C.b'), ['Post.author', 'Post.publish', 'Post.scopeLive', 'User.ping', 'User.posts']);
  assert.deepEqual(g.from('C.c'), ['Mailer.send']);
});
