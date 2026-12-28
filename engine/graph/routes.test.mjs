// The route reader against written answers: 26 samples of frameworks in nine languages, and what is not a route.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { openGraph } from "./index.mjs";
import { extractRoutes } from "./routes/index.mjs";
import { citesRoute, joinRoutePath, normalizeRoutePath, resolveRoutes, routeRefs, verifyRouteProposals } from "./routes/route.mjs";

const fixtures = fileURLToPath(new URL("./test-data/routes/", import.meta.url));

function files(sample) {
  const root = join(fixtures, sample), found = [];
  const walk = (directory) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path);
      else found.push({ path: relative(root, path).replaceAll("\\", "/"), content: readFileSync(path, "utf8") });
    }
  };
  walk(root);
  return found;
}

const render = (routes) => routes.map(route => `${route.method} ${route.path} ${route.file}:${route.line} ${route.handlerRef ?? "-"}`);

test("every framework fixture yields its golden route inventory, prefixes and mounts resolved", async () => {
  const golden = JSON.parse(readFileSync(join(fixtures, "golden.json"), "utf8"));
  assert.equal(Object.keys(golden).length, 26);
  for (const [fixture, expected] of Object.entries(golden)) {
    const routes = extractRoutes(files(fixture));
    assert.deepEqual(render(routes), expected, fixture);
  }
});

test("the eight evaluation services' route counts and the prefixes their registrations alone omit", async () => {
  const counts = {};
  const inventory = async (fixture) => extractRoutes(files(fixture));
  for (const fixture of ["express-quiz", "fastapi-players", "flask-microblog", "spring-realworld", "gin-realworld", "rails-todos", "laravel-realworld", "axum-urlshort"]) counts[fixture] = (await inventory(fixture)).length;
  assert.deepEqual(counts, { "express-quiz": 15, "fastapi-players": 7, "flask-microblog": 29, "spring-realworld": 19, "gin-realworld": 27, "rails-todos": 15, "laravel-realworld": 19, "axum-urlshort": 28 });
  const keys = async (fixture) => new Set((await inventory(fixture)).map(route => `${route.method} ${route.path}`));
  // `app.use("/api/questions", questionRoutes)` mounts a router declared in another file.
  assert.ok((await keys("express-quiz")).has("GET /api/questions/{id}"));
  // `register_blueprint(users, url_prefix="/api")` inside an application factory.
  assert.ok((await keys("flask-microblog")).has("GET /api/users/{id}/followers"));
  // A class-level `@RequestMapping(path = "articles/{slug}/favorite")` with a bare `@PostMapping`.
  assert.ok((await keys("spring-realworld")).has("POST /articles/{slug}/favorite"));
  // `users.UsersRegister(v1.Group("/users"))` across packages, with `r.Group("/api")`.
  assert.ok((await keys("gin-realworld")).has("POST /api/users/login"));
  // Nested `resources :todos do resources :items end` in a module scope.
  assert.ok((await keys("rails-todos")).has("PATCH /todos/{todo_id}/items/{id}"));
  // The provider loads routes/api.php under `prefix('api')`.
  assert.ok((await keys("laravel-realworld")).has("DELETE /api/articles/{slug}/comments/{id}"));
  // `.nest("/api/v1/auth", auth::router())` through a `use … as auth` alias.
  assert.ok((await keys("axum-urlshort")).has("POST /api/v1/auth/sign-in"));
});

test("route discovery is independent of file order and binds handlers to their spans", async () => {
  const input = files("gin-realworld");
  const forward = render(extractRoutes(input));
  const reversed = render(extractRoutes([...input].reverse()));
  assert.deepEqual(reversed, forward);
  const login = extractRoutes(input).find(route => route.path === "/api/users/login");
  assert.deepEqual([login.handler, login.file, login.line, login.handlerRef], ["UsersLogin", "users/routers.go", 13, "users/routers.go:94-114"]);
  assert.deepEqual(routeRefs(login), ["users/routers.go:13", "users/routers.go:94-114"]);
  assert.ok(citesRoute("users/routers.go:100", login) && citesRoute("users/routers.go:13", login) && !citesRoute("users/routers.go:20", login));
});

test("HTTP clients are not routers, however they are named", () => {
  const routes = extractRoutes([
    { path: "web/client.ts", content: "import axios from \"axios\";\nconst api = axios.create({ baseURL: \"/api\" });\nexport const users = () => api.get(\"/users\");\nconst cache = new Map();\ncache.get(\"/key\");\n" },
    { path: "app/Services/Remote.php", content: "<?php\n$client = new Client();\n$client->get('/status');\n$api->post('/orders', []);\n" },
    { path: "worker/fetch.py", content: "import requests\n\ndef sync():\n    requests.get(\"/remote\")\n" },
  ]);
  assert.deepEqual(routes, []);
});

test("paths of every framework syntax become one canonical form", () => {
  assert.equal(normalizeRoutePath("/users/:id"), "/users/{id}");
  assert.equal(normalizeRoutePath("/users/<int:id>/posts"), "/users/{id}/posts");
  assert.equal(normalizeRoutePath("users/{id:int}"), "/users/{id}");
  assert.equal(normalizeRoutePath("/hello/<name>"), "/hello/{name}");
  assert.equal(normalizeRoutePath("/files/*path"), "/files/{path}");
  assert.equal(normalizeRoutePath("/files/{rest...}"), "/files/{rest}");
  assert.equal(normalizeRoutePath("^articles/(?P<year>[0-9]{4})/$"), "/articles/{year}/");
  assert.equal(normalizeRoutePath("/a b"), null);
  assert.equal(normalizeRoutePath("/a/../b"), null);
  assert.equal(joinRoutePath("/api/", "/users"), "/api/users");
  assert.equal(joinRoutePath("/api", ""), "/api");
});

test("prefix resolution follows every mount chain and stops at cycles", () => {
  const declaration = (router, path) => ({ router, methods: ["GET"], path, handler: null, file: "app.js", line: 1, handlerRef: null, framework: "express" });
  const routes = resolveRoutes({
    declarations: [declaration("users", "/:id"), declaration("loop", "/x")],
    mounts: [{ parent: "app", child: "api", prefix: "/api" }, { parent: "api", child: "users", prefix: "/users" }, { parent: "admin", child: "users", prefix: "/admin/users" },
      { parent: "loop", child: "loop2", prefix: "/a" }, { parent: "loop2", child: "loop", prefix: "/b" }],
  });
  assert.deepEqual(routes.map(route => route.path), ["/admin/users/{id}", "/api/users/{id}"]);
});

test("a model's proposed route is admitted only where its cited line carries the literal path", () => {
  const sources = new Map([["server.cr", "require \"kemal\"\n\nget \"/hello/:name\" do |env|\n  \"hi\"\nend\n"]]);
  const admitted = verifyRouteProposals([
    { method: "get", path: "/hello/:name", file: "server.cr", line: 3 },
    { method: "POST", path: "/hello/:name", file: "server.cr", line: 4 },
    { method: "GET", path: "/invented", file: "server.cr", line: 3 },
    { method: "BREW", path: "/hello/:name", file: "server.cr", line: 3 },
    { method: "GET", path: "/hello/:name", file: "elsewhere.cr", line: 3 },
  ], sources);
  assert.deepEqual(admitted.map(route => [route.method, route.path, route.file, route.line, route.origin]), [["GET", "/hello/{name}", "server.cr", 3, "model"]]);
});

test("Ruby's instance variables and what only looks like one", () => {
  assert.deepEqual(extractRoutes([{ path: "config/routes.rb", content: "Rails.application.routes.draw do\n  x = /@/ =~ '@' ? @a : @@b\n  get '/ping', to: 'ping#show'\nend\n" }]).map(route => `${route.method} ${route.path}`), ["GET /ping"]);
});

test("a plain Node server: the method and the path its callback asks for", () => {
  const server = (condition) => extractRoutes([{ path: "server.mjs", content: `import { createServer } from "node:http";
createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (${condition}) { res.end("[]"); return; }
  if (req.method === "POST") return other(req, res);
}).listen(3000);
` }]).map(route => `${route.method} ${route.path}:${route.line}`);
  assert.deepEqual(server('req.method === "GET" && url.pathname === "/orders"'), ["GET /orders:4"]);
  assert.deepEqual(server('"/orders" === url.pathname && "GET" === req.method'), ["GET /orders:4"]);
  assert.deepEqual(server('req.method === "GET" && other.pathname === "/orders"'), []);
  assert.deepEqual(server('req.method === "GET" && url.pathname === "/orders" && ready'), []);
});

test("Go's net/http goes by the name its import gives it, and a pattern may begin with a host", () => {
  const route = (content) => render(extractRoutes([{ path: "main.go", content }])).map(line => line.split(" ").slice(0, 2).join(" "));
  assert.deepEqual(route('package main\nimport web "net/http"\nfunc ready(w web.ResponseWriter, r *web.Request) {}\nfunc main() {\n\tweb.HandleFunc("/ready", ready)\n\tmux := web.NewServeMux()\n\tmux.HandleFunc("GET example.com/host", ready)\n\tmux.HandleFunc("example.com/any", ready)\n}\n'),
    ["ANY /any", "GET /host", "ANY /ready"]);
  assert.deepEqual(route('package main\nimport http "example.com/own/http"\nfunc main() { http.HandleFunc("/mine", nil) }\n'), []);
});

test("a router is found and put under its address when the library is loaded in a chain, and when it is handed on twice", async () => {
  const of = async (files) => (await openGraph(Object.entries(files).map(([path, text]) => ({ path, text })))).routes().map(route => route.title);
  assert.deepEqual(await of({
    "server.js": "const express = require('express');\nconst app = express();\napp.use('/app', require('./routes/app')());\n",
    "routes/app.js": "var router = require('express').Router();\nmodule.exports = function () {\n  router.get('/learn', (req, res) => res.send('x'));\n  return router;\n};\n",
  }), ["GET /app/learn"]);
  const twice = {
    "routes/index.js": "const notes = require('./notes');\nmodule.exports = (router) => { notes(router); return router; };\n",
    "routes/notes.js": "module.exports = (own) => { own.route('/notes').get((req, res) => res.json([])); };\n",
  }, app = (use) => `const express = require('express');\nconst app = express();\nconst router = express.Router();\nconst routes = require('./routes/index.js');\n${use}\n`;
  assert.deepEqual(await of({ ...twice, "app.js": app("app.use('/api', routes(router));") }), ["GET /api/notes"]);
  assert.deepEqual(await of({ ...twice, "app.js": app("routes(router);\napp.use('/api', router);") }), ["GET /api/notes"]);
  assert.deepEqual(await of({ ...twice, "app.js": app("routes(app);") }), ["GET /notes"]);
});
