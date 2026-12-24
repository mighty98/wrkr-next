// Go routes, followed by value: the address of a route is what its router got on the way from where it was made.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isConfig, languageOf, openGraph } from './index.mjs';
import { normalizeRoutePath } from './routes/route.mjs';

const TOLD = fileURLToPath(new URL('./test-data/routes/', import.meta.url));
async function routesOf(files) {
  const g = await openGraph(files.filter((f) => languageOf(f.path) || isConfig(f.path)));
  g.http.gives();
  const { owners, mods } = g.resolver;
  return g.http.served.routers.routes([...mods.values()]).map((x) => `${x.method || 'ANY'} ${normalizeRoutePath(x.path)} ${x.file}:${x.line} ${x.fn ? `${owners.get(x.fn).mod.path}:${x.fn.start}-${x.fn.end}` : '-'}`).sort();
}
const go = (files) => routesOf(Object.entries({ 'go.mod': 'module example.com/shop\n', ...files }).map(([path, text]) => ({ path, text })));

test('the written answers for gin, chi, echo, gorilla and net/http, without reading a name', async () => {
  const told = JSON.parse(readFileSync(join(TOLD, 'golden.json'), 'utf8'));
  for (const sample of ['gin-realworld', 'synthetic/go-chi', 'synthetic/go-echo', 'synthetic/go-gorilla', 'synthetic/go-nethttp']) {
    const files = [], walk = (d, p = '') => { for (const n of readdirSync(d)) if (statSync(join(d, n)).isDirectory()) walk(join(d, n), `${p}${n}/`); else files.push({ path: p + n, text: readFileSync(join(d, n), 'utf8') }); };
    walk(join(TOLD, sample));
    if (sample === 'gin-realworld') files.push({ path: 'go.mod', text: 'module github.com/gothinkster/golang-gin-realworld-example-app\n' });
    assert.deepEqual(await routesOf(files), [...told[sample]].sort(), sample);
  }
});

const SHOP = {
  'server/server.go': `package server

import "github.com/gorilla/mux"

type Server struct {
	RootRouter *mux.Router
	Router     *mux.Router
}

func New(subpath string) *Server {
	s := &Server{RootRouter: mux.NewRouter()}
	s.Router = s.RootRouter.PathPrefix(subpath).Subrouter()
	return s
}
`,
  'model/model.go': 'package model\n\nconst APIURLSuffix = "/api/v4"\n',
  'api/api.go': `package api

import (
	"net/http"

	"example.com/shop/model"
	"example.com/shop/server"
	"github.com/gorilla/mux"
)

type Routes struct {
	APIRoot *mux.Router
	Users   *mux.Router
	User    *mux.Router
}

type API struct {
	srv        *server.Server
	BaseRoutes *Routes
}

type Context struct{ UserID string }
type handlerFunc func(*Context, http.ResponseWriter, *http.Request)
type Handler struct {
	Handle  handlerFunc
	Session bool
}

func (h Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) { h.Handle(&Context{}, w, r) }

func (api *API) SessionRequired(h handlerFunc) http.Handler {
	handler := &Handler{Handle: h, Session: true}
	return handler
}

func Init(srv *server.Server) *API {
	api := &API{srv: srv, BaseRoutes: &Routes{}}
	api.BaseRoutes.APIRoot = srv.Router.PathPrefix(model.APIURLSuffix).Subrouter()
	api.BaseRoutes.Users = api.BaseRoutes.APIRoot.PathPrefix("/users").Subrouter()
	api.BaseRoutes.User = api.BaseRoutes.APIRoot.PathPrefix("/users/{user_id:[A-Za-z0-9]+}").Subrouter()
	api.InitUser()
	return api
}
`,
  'api/user.go': `package api

import "net/http"

func (api *API) InitUser() {
	api.BaseRoutes.Users.Handle("", api.SessionRequired(createUser)).Methods(http.MethodPost)
	api.BaseRoutes.User.Handle("", api.SessionRequired(getUser)).Methods(http.MethodGet)
	api.BaseRoutes.User.Handle("/patch", api.SessionRequired(patchUser)).Methods("PUT", "PATCH")
}

func createUser(c *Context, w http.ResponseWriter, r *http.Request) {}
func getUser(c *Context, w http.ResponseWriter, r *http.Request)    {}
func patchUser(c *Context, w http.ResponseWriter, r *http.Request)  {}
`,
  'main.go': 'package main\n\nimport (\n\t"example.com/shop/api"\n\t"example.com/shop/server"\n)\n\nfunc main() { api.Init(server.New("/")) }\n',
};

test('routers in the fields of a struct, set in one package and used in another', async () => {
  assert.deepEqual(await go(SHOP), [
    'GET /api/v4/users/{user_id} api/user.go:7 api/user.go:12-12',
    'PATCH /api/v4/users/{user_id}/patch api/user.go:8 api/user.go:13-13',
    'POST /api/v4/users api/user.go:6 api/user.go:11-11',
    'PUT /api/v4/users/{user_id}/patch api/user.go:8 api/user.go:13-13',
  ]);
});

const main = (body) => ({ 'main.go': `package main

import (
	"net/http"
	"os"

	"github.com/gorilla/mux"
)

func list(w http.ResponseWriter, r *http.Request) {}

func main() {
	r := mux.NewRouter()
	${body}
}

func inner() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("GET /orders", list)
	return m
}
` });

test('a start that comes from the settings is the same for all; anything else that is not known is no route', async () => {
  const inner = 'GET /orders main.go:19 main.go:10-10';
  assert.deepEqual(await go(main('r.PathPrefix(os.Getenv("BASE")).Subrouter().HandleFunc("/list", list)')), ['ANY /list main.go:14 main.go:10-10', inner]);
  assert.deepEqual(await go(main('r.PathPrefix("/api").Subrouter().HandleFunc("/list/"+os.Getenv("KIND"), list)')), [inner]);
  assert.deepEqual(await go(main('r.Handle("/api/", http.StripPrefix("/api", inner()))')), ['GET /api/orders main.go:19 main.go:10-10']);
  // the same routes under two addresses are there twice
  assert.deepEqual(await go(main('r.Handle("/a", inner())\n\tr.Handle("/b", inner())')), ['GET /a/orders main.go:20 main.go:10-10', 'GET /b/orders main.go:20 main.go:10-10']);
});
