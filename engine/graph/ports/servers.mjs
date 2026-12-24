// What a handler of each framework is given and how it answers: facts, like a type file. Frameworks are named as the
// route reader names them.
//
//   request  { at, body, beside }   the parameter that is the request, the ways from it to the content that was sent,
//            and what else is on it: anything not named may have been put there by somebody who read the content
//   answers  { at, calls, same }   the parameter that answers: the functions that send their first argument as the
//            answer, and the ones that give the same thing back (`res.status(400).json(...)`)
//   gives    the handler's own result is the answer
//   wraps    functions of the framework that make an answer of their first argument: { module: [name] }
//   from     { module, name }: the request is not a parameter but something imported

const express = { request: { at: 0, body: [['body']], beside: ['params', 'query', 'headers', 'method', 'url', 'originalUrl', 'path', 'baseUrl', 'hostname', 'ip', 'ips', 'protocol', 'secure', 'cookies', 'signedCookies', 'session', 'user', 'get', 'header', 'accepts', 'is', 'on', 'app', 'socket', 'connection'] }, answers: { at: 1, calls: ['json', 'send', 'jsonp'], same: ['status', 'set', 'header', 'type', 'cookie', 'clearCookie', 'vary', 'append', 'links', 'location', 'attachment', 'contentType'] } };

export const SERVERS = {
  express,
  fastify: { request: { at: 0, body: [['body']], beside: ['params', 'query', 'headers', 'method', 'url', 'ip', 'id', 'log', 'hostname', 'protocol', 'user'] }, answers: { at: 1, calls: ['send'], same: ['status', 'code', 'header', 'headers', 'type'] }, gives: true },
  next: { request: { at: 0, body: [['body']], beside: ['query', 'headers', 'method', 'url', 'cookies', 'socket', 'env', 'preview', 'draftMode', 'on'] }, answers: { at: 1, calls: ['json', 'send'], same: ['status', 'setHeader'] } },
  'next app': { request: { at: 0, body: [['json', '()']], beside: ['headers', 'method', 'url', 'cookies', 'nextUrl', 'text', 'formData'] }, gives: true, wraps: { 'next/server': ['NextResponse.json', 'Response.json'], null: ['Response.json'] } },
  sveltekit: { request: { at: 0, body: [['request', 'json', '()']], beside: ['params', 'url', 'cookies', 'locals', 'setHeaders', 'platform', 'fetch', 'headers', 'method'] }, gives: true, wraps: { '@sveltejs/kit': ['json'], null: ['Response.json'] } },
  hono: { request: { at: 0, body: [['req', 'json', '()']], beside: ['json', 'text', 'html', 'body', 'header', 'status', 'redirect', 'env', 'get', 'set', 'var', 'param', 'query', 'method', 'url', 'path'] }, answers: { at: 0, calls: ['json'], same: [] } },
  flask: { request: { from: 'flask', name: 'request', body: [['json'], ['get_json', '()'], ['form'], ['data'], ['get_data', '()']], beside: ['args', 'headers', 'method', 'path', 'url', 'cookies', 'remote_addr', 'host', 'endpoint', 'blueprint', 'view_args', 'is_json', 'content_type', 'user_agent', 'referrer', 'base_url', 'url_root'] }, gives: true, wraps: { flask: ['jsonify', 'make_response'] } },
  django: { request: { at: 0, body: [['data'], ['POST'], ['body']], beside: ['GET', 'META', 'headers', 'method', 'path', 'path_info', 'user', 'auth', 'session', 'COOKIES', 'content_type', 'query_params', 'build_absolute_uri', 'get_full_path', 'get_host', 'is_secure', 'resolver_match', 'scheme'] }, gives: true, wraps: { 'django.http': ['JsonResponse'], 'rest_framework.response': ['Response'] } },
};

/**
 * Go: the request is known by its type, whatever it is kept in, and an answer is what is made into text (replies.mjs):
 * `encodes` makes a text of a value, `writes` writes a value with what the call was made with; `writer` is the type of what the
 * answer is written with, `on` which of its methods write a text, and `beside` what else can be done with one that says
 * nothing of a value.
 */
const golang = { request: { from: 'net/http', name: 'Request', body: [['Body']], beside: ['Header', 'Method', 'URL', 'Context', 'WithContext', 'Host', 'RemoteAddr', 'RequestURI', 'Cookie', 'Cookies', 'UserAgent', 'Referer', 'PathValue', 'TLS', 'ContentLength', 'Clone', 'Pattern'] }, text: { encodes: { go: { 'encoding/json': { Marshal: 0, MarshalIndent: 0 }, 'github.com/json-iterator/go': { Marshal: 0, MarshalIndent: 0 } } }, writes: { go: { 'encoding/json': { 'NewEncoder.().Encode': 0 } } }, on: { go: { Write: 0 } }, writer: { 'net/http': 'ResponseWriter' }, beside: { 'net/http': ['Error', 'Redirect', 'NotFound', 'SetCookie', 'MaxBytesReader'], 'encoding/json': ['NewEncoder'] } } };
for (const n of ['net/http', 'gorilla', 'chi', 'httprouter']) SERVERS[n] = golang;

/**
 * What a library's routers are made with, and what each call on one does:
 *   make     functions that make one; `itself`: functions of the package that work on one it keeps
 *   loose    a route `/` of a router that is under `/orders` is `/orders`
 *   calls    `path` which argument is a part of the address, `typed` when a method may stand before it, `group` when it is
 *            only the start of others; `handler` which one answers; the method by the name of the call (`method`, true for
 *            any), in an argument (`methodAt`), or in all of them (`methods`). One with nothing gives the same router back.
 */
const verbs = (names, more) => Object.fromEntries(names.map((n) => [n, { method: n.toUpperCase(), path: 0, ...more }]));
const UPPER = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'], CAPITAL = ['Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options'];
const plain = (...names) => Object.fromEntries(names.map((n) => [n, {}])), group = { path: 0, group: true }, route = { path: 0, handler: 1 };
export const ROUTERS = {
  go: {
    'github.com/gorilla/mux': { framework: 'gorilla', make: ['NewRouter'], calls: { PathPrefix: group, Path: { path: 0 }, Handle: route, HandleFunc: route, Handler: { handler: 0 }, HandlerFunc: { handler: 0 }, Methods: { methods: true }, ...plain('Subrouter', 'NewRoute', 'StrictSlash', 'SkipClean', 'UseEncodedPath', 'Host', 'Queries', 'Headers', 'HeadersRegexp', 'Schemes', 'Name', 'MatcherFunc') } },
    'github.com/go-chi/chi': { framework: 'chi', loose: true, make: ['NewRouter', 'NewMux'], calls: { ...verbs(CAPITAL, { handler: 1 }), Route: group, Mount: route, Handle: route, HandleFunc: route, Method: { methodAt: 0, path: 1, handler: 2 }, MethodFunc: { methodAt: 0, path: 1, handler: 2 }, ...plain('With', 'Group') } },
    'github.com/gin-gonic/gin': { framework: 'gin', make: ['New', 'Default'], calls: { ...verbs(UPPER, { handler: -1 }), Any: { path: 0, handler: -1, method: true }, Handle: { methodAt: 0, path: 1, handler: -1 }, Match: { methodAt: 0, path: 1, handler: -1 }, Group: group } },
    'github.com/labstack/echo': { framework: 'echo', make: ['New'], calls: { ...verbs(UPPER, { handler: 1 }), Any: { path: 0, handler: 1, method: true }, Add: { methodAt: 0, path: 1, handler: 2 }, Match: { methodAt: 0, path: 1, handler: 2 }, Group: group } },
    'github.com/gofiber/fiber': { framework: 'fiber', make: ['New'], calls: { ...verbs(CAPITAL, { handler: -1 }), All: { path: 0, handler: -1, method: true }, Add: { methodAt: 0, path: 1, handler: -1 }, Group: group, Route: group, Mount: route } },
    'github.com/julienschmidt/httprouter': { framework: 'httprouter', make: ['New'], calls: { ...verbs(UPPER, { handler: 1 }), Handle: { methodAt: 0, path: 1, handler: 2 }, Handler: { methodAt: 0, path: 1, handler: 2 }, HandlerFunc: { methodAt: 0, path: 1, handler: 2 } } },
    'net/http': { framework: 'net/http', make: ['NewServeMux'], itself: ['Handle', 'HandleFunc'], calls: { Handle: { ...route, typed: true }, HandleFunc: { ...route, typed: true } } },
  },
};

/** Classes a view extends that answer no method by themselves. */
export const PLAIN_VIEWS = { 'django.views': ['View'], 'django.views.generic': ['View', 'TemplateView'], 'rest_framework.views': ['APIView'], 'flask.views': ['MethodView'], object: ['object'] };

/**
 * The modules a language's servers are built with: a file that has nothing from one of them, and gets nothing made with
 * one, declares no route. For a language that is not here every file is read.
 */
export const SERVER_MODULES = {
  ecma: ['express', 'koa', 'koa-router', '@koa/router', 'fastify', 'hono', '@hono/zod-openapi', 'elysia', '@nestjs/common', 'http', 'node:http', 'https', 'node:https'],
  python: ['fastapi', 'starlette', 'flask', 'quart', 'sanic', 'apifairy', 'flask_restful', 'flask_restx', 'flask_openapi3', 'django.urls', 'django.conf.urls', 'rest_framework'],
  go: ['net/http', 'github.com/gin-gonic/gin', 'github.com/labstack/echo', 'github.com/go-chi/chi', 'github.com/gorilla/mux', 'github.com/gofiber/fiber', 'github.com/julienschmidt/httprouter'],
  java: ['org.springframework.web', 'org.springframework.stereotype', 'jakarta.ws.rs', 'javax.ws.rs', 'io.micronaut.http'],
  kotlin: ['org.springframework.web', 'org.springframework.stereotype', 'jakarta.ws.rs', 'javax.ws.rs', 'io.micronaut.http'],
};

/** Classes that stand for data: what extends one of them is a list of fields with their types. */
export const MODELS = {
  python: { typing: { TypedDict: 'dict' }, typing_extensions: { TypedDict: 'dict' }, pydantic: { BaseModel: 'model' }, 'pydantic.main': { BaseModel: 'model' }, 'rest_framework.typing': {} },
};

/**
 * What checks a value against fields that are written down.
 *   classes  a class of the project that extends one of these is made with the value; its fields are those that are made
 *            with a field of the library. `at` where the value is given, `own` methods that, written anew, may change which
 *            names are read; `kinds` what each sort of field takes, `loose` when it takes a number for a text and back
 *   schemas  `make` a function that gets the fields as an object, `check` the ones on it that are given the value;
 *            `less` the ones that make a field one that may be left out, `open` those after which more is let through
 */
const drf = {
  at: ['kw.data', '1'], own: ['to_internal_value', 'run_validation', 'get_fields'], partial: 'kw.partial', optional: { required: 'False', default: null, read_only: 'True' }, loose: true,
  kinds: { CharField: 'string', EmailField: 'string', URLField: 'string', SlugField: 'string', UUIDField: 'string', RegexField: 'string', IPAddressField: 'string', DateTimeField: 'string', DateField: 'string', TimeField: 'string', IntegerField: 'number', FloatField: 'number', DecimalField: 'number', BooleanField: 'boolean', NullBooleanField: 'boolean', ListField: 'list', MultipleChoiceField: 'list', DictField: 'object', JSONField: undefined, ChoiceField: undefined },
};
export const CHECKS = {
  python: { classes: { 'rest_framework.serializers': { Serializer: drf, ModelSerializer: drf }, rest_framework: { Serializer: drf, ModelSerializer: drf } } },
  ecma: {
    schemas: {
      zod: { roots: ['z', 'default', '*'], make: ['object', 'strictObject'], check: ['parse', 'safeParse', 'parseAsync', 'safeParseAsync'], less: ['optional', 'nullish', 'default', 'catch'], open: ['passthrough', 'catchall', 'looseObject'], list: ['array'], partial: ['partial', 'deepPartial'], more: ['extend', 'augment', 'merge'], same: ['strict', 'strip', 'refine', 'superRefine', 'transform', 'describe', 'brand', 'nullable', 'min', 'max', 'optional', 'default', 'nullish'], kinds: { string: 'string', number: 'number', boolean: 'boolean', array: 'list', object: 'object', record: 'object', enum: 'string', literal: undefined } },
      yup: { roots: ['*', 'default', 'object'], make: ['object', 'shape'], check: ['validate', 'validateSync', 'cast', 'isValid'], needs: ['required'], loose: true, open: [], list: ['array'], partial: ['partial'], more: ['shape', 'concat'], same: ['noUnknown', 'strict', 'required', 'optional'], kinds: { string: 'string', number: 'number', boolean: 'boolean', bool: 'boolean', array: 'list', object: 'object' } },
    },
  },
};
