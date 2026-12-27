// Where values come into a program, by the library that brings them: facts, like a type file. What is not here is not
// guessed at.

/** A request of the web platform, as `fetch` has it: what Remix, SvelteKit, Next's app folder and Hono's `raw` hand over. */
const WEB = { body: 'body', json: 'body', text: 'body', arrayBuffer: 'body', blob: 'body', formData: 'form', headers: 'header', url: 'url' };
/** One of Java's servlets, one name for each of its getters. */
const SERVLET = {
  getParameter: 'query', getParameterValues: 'query', getParameterMap: 'query', getQueryString: 'query', getHeader: 'header', getHeaders: 'header', getCookies: 'cookie', getInputStream: 'body', getReader: 'body', getPart: 'form', getParts: 'form',
  getRequestURI: 'url', getRequestURL: 'url', getPathInfo: 'url',
};
const EXPRESS = { body: 'body', rawBody: 'body', query: 'query', params: 'param', param: 'param', headers: 'header', header: 'header', get: 'header', cookies: 'cookie', signedCookies: 'cookie', files: 'form', file: 'form', url: 'url', originalUrl: 'url', path: 'url', hostname: 'header', host: 'header' };
/**
 * What each part of a request is called, by the library whose request it is: facts of its manual. A name another framework
 * has means nothing here. By the name the route reader has for the framework, or the module its type is from.
 */
export const PARTS = {
  express: EXPRESS, 'express-serve-static-core': EXPRESS, koa: { body: 'body', query: 'query', querystring: 'query', params: 'param', headers: 'header', header: 'header', get: 'header', url: 'url', path: 'url', host: 'header', hostname: 'header' },
  fastify: { body: 'body', query: 'query', params: 'param', headers: 'header', cookies: 'cookie', file: 'form', files: 'form', parts: 'form', url: 'url', hostname: 'header', host: 'header' },
  next: { body: 'body', query: 'query', headers: 'header', cookies: 'cookie', url: 'url' }, 'next app': { ...WEB, cookies: 'cookie', nextUrl: 'url', searchParams: 'query' }, 'next/server': { ...WEB, cookies: 'cookie', nextUrl: 'url', searchParams: 'query' },
  sveltekit: { ...WEB, params: 'param', cookies: 'cookie', searchParams: 'query' }, web: { ...WEB, searchParams: 'query' },
  hono: { json: 'body', text: 'body', parseBody: 'form', formData: 'form', query: 'query', queries: 'query', param: 'param', header: 'header', url: 'url', path: 'url' },
  flask: { json: 'body', get_json: 'body', data: 'body', get_data: 'body', form: 'form', files: 'form', args: 'query', values: 'query', view_args: 'param', headers: 'header', cookies: 'cookie', url: 'url', path: 'url', full_path: 'url', host: 'header' },
  django: { body: 'body', data: 'body', POST: 'form', FILES: 'form', GET: 'query', query_params: 'query', headers: 'header', META: 'header', COOKIES: 'cookie', path: 'url', path_info: 'url', get_full_path: 'url', build_absolute_uri: 'url', get_host: 'header' },
  fastapi: { body: 'body', json: 'body', form: 'form', query_params: 'query', path_params: 'param', headers: 'header', cookies: 'cookie', url: 'url' },
  servlet: SERVLET, webflux: { pathVariable: 'param', queryParam: 'query', queryParams: 'query', bodyToMono: 'body', bodyToFlux: 'body', headers: 'header', cookies: 'cookie', uri: 'url', path: 'url' },
  upload: { getOriginalFilename: 'form', getBytes: 'form', getInputStream: 'form', getName: 'form', filename: 'form', read: 'form', file: 'form' },
  'net/http': { Body: 'body', FormValue: 'form', PostFormValue: 'form', PostForm: 'form', Form: 'form', FormFile: 'form', MultipartForm: 'form', URL: 'url', Query: 'query', PathValue: 'param', Header: 'header', Cookie: 'cookie', Cookies: 'cookie', Host: 'header', RequestURI: 'url', UserAgent: 'header', Referer: 'header' },
  aspnet: { Query: 'query', Form: 'form', Headers: 'header', Cookies: 'cookie', RouteValues: 'param', Body: 'body', Path: 'url', QueryString: 'query', Host: 'header' },
};
/** Calls that give one thing of such a part by its name. */
export const TAKES = new Set(['get', 'getAll', 'getlist', 'header', 'query', 'param', 'params', 'cookie']);

/** Notes at a parameter that say which part of the request it is: by the library they are from. */
export const NOTED = {
  '@nestjs/common': { Query: 'query', Param: 'param', Body: 'body', Headers: 'header', UploadedFile: 'form', UploadedFiles: 'form' },
  'org.springframework.web': { RequestParam: 'query', PathVariable: 'param', RequestBody: 'body', RequestHeader: 'header', CookieValue: 'cookie', ModelAttribute: 'form', RequestPart: 'form' },
  'io.micronaut.http': { QueryValue: 'query', PathVariable: 'param', Body: 'body', Header: 'header', CookieValue: 'cookie', Part: 'form' },
  'jakarta.ws.rs': { QueryParam: 'query', PathParam: 'param', HeaderParam: 'header', CookieParam: 'cookie', FormParam: 'form' },
  'javax.ws.rs': { QueryParam: 'query', PathParam: 'param', HeaderParam: 'header', CookieParam: 'cookie', FormParam: 'form' },
  'org.jboss.resteasy': { RestQuery: 'query', RestPath: 'param', RestHeader: 'header', RestCookie: 'cookie', RestForm: 'form' },
  'Microsoft.AspNetCore.Mvc': { FromQuery: 'query', FromRoute: 'param', FromBody: 'body', FromHeader: 'header', FromForm: 'form' },
};

/** Functions a framework runs for a request by the name a file of a folder gives them out under: `params` what each is given. */
const web = { request: 'request', params: 'param', cookies: 'cookie', url: 'url' };
export const NAMED = {
  '@remix-run/node': { files: /(^|\/)app\/(root|entry\.server|routes\/.*)\.\w+$/, names: ['loader', 'action'], given: web },
  '@remix-run/react': { files: /(^|\/)app\/(root|routes\/.*)\.\w+$/, names: ['loader', 'action'], given: web },
  'react-router': { files: /(^|\/)app\/(root|routes\/.*)\.\w+$/, names: ['loader', 'action'], given: web },
  '@sveltejs/kit': { files: /(^|\/)src\/routes\/(.*\/)?\+(page|layout)\.server\.\w+$/, names: ['load', 'actions'], given: web },
};

/** What reads a setting. `at` the argument with its name, `or` the one that is taken when it is not set; a place without a call is read by the name behind it. */
export const SETTINGS = {
  ecma: { null: { 'process.env': {}, 'Bun.env': {}, 'import.meta.env': {} }, 'node:process': { env: {}, 'default.env': {} }, process: { env: {}, 'default.env': {} }, '@nestjs/config': { 'ConfigService.get': { at: 0, or: 1 }, 'ConfigService.getOrThrow': { at: 0 } } },
  python: { os: { environ: {}, 'environ.get': { at: 0, or: 1 }, getenv: { at: 0, or: 1 } }, decouple: { config: { at: 0, or: 'default' } } },
  go: { os: { Getenv: { at: 0 }, LookupEnv: { at: 0 } } },
  ruby: { null: { ENV: {}, 'ENV.fetch': { at: 0, or: 1 } } },
  php: { null: { getenv: { at: 0 }, env: { at: 0, or: 1 }, $_ENV: {} } },
  java: { 'java.lang': { 'System.getenv': { at: 0 }, 'System.getProperty': { at: 0, or: 1 } }, null: { 'System.getenv': { at: 0 }, 'System.getProperty': { at: 0, or: 1 } } },
  kotlin: { null: { 'System.getenv': { at: 0 }, 'System.getProperty': { at: 0, or: 1 } } },
  csharp: { System: { 'Environment.GetEnvironmentVariable': { at: 0 } }, null: { 'Environment.GetEnvironmentVariable': { at: 0 } } },
};
/** Notes that put a setting into a field or a parameter, `${name:instead}`. */
export const SET_BY = { 'org.springframework.beans.factory.annotation': ['Value'], 'io.micronaut.context.annotation': ['Value'], 'org.eclipse.microprofile.config.inject': ['ConfigProperty'] };

/** Functions that give the same things again in another wrapping: what is taken out of the result is taken out of their last argument. */
export const COPIES = {
  ecma: ['structuredClone', 'JSON.parse', 'Object.freeze', 'Object.assign', 'Object.fromEntries', 'Array.from'], python: ['dict', 'list', 'tuple', 'copy.copy', 'copy.deepcopy', 'json.loads'],
  java: ['Map.copyOf', 'List.copyOf', 'Set.copyOf', 'HashMap', 'LinkedHashMap', 'ArrayList', 'Optional.of', 'Optional.ofNullable'],
};

/** Libraries whose answers were stored before. */
export const STORES = {
  ecma: ['pg', 'mysql', 'mysql2', 'mysql2/promise', 'sqlite3', 'better-sqlite3', 'mongodb', 'mongoose', 'monk', 'knex', 'sequelize', 'typeorm', '@prisma/client', 'drizzle-orm', 'redis', 'ioredis', 'kysely', 'node:sqlite', 'marsdb'],
  python: ['sqlite3', 'psycopg2', 'psycopg', 'pymysql', 'MySQLdb', 'mysql', 'sqlalchemy', 'flask_sqlalchemy', 'django.db', 'pymongo', 'redis', 'peewee', 'sqlmodel'],
  java: ['org.springframework.data', 'org.springframework.jdbc', 'jakarta.persistence', 'javax.persistence', 'java.sql', 'org.hibernate', 'io.micronaut.data'],
  kotlin: ['org.springframework.data', 'org.springframework.jdbc', 'jakarta.persistence', 'javax.persistence', 'java.sql', 'org.hibernate', 'io.micronaut.data'],
  go: ['database/sql', 'gorm.io/gorm', 'github.com/jmoiron/sqlx', 'github.com/jackc/pgx'],
  csharp: ['Microsoft.EntityFrameworkCore', 'System.Data', 'Dapper'],
  php: ['Illuminate.Database', 'Doctrine.ORM'], ruby: ['ActiveRecord'],
};
/** Notes that make a class one of stored records. */
export const RECORDS = { Entity: 1, Table: 1, Document: 1, MappedEntity: 1, MappedSuperclass: 1 };

/** Is a module this library, or a part of it? */
export const isOf = (from, lib) => from === lib || (from.startsWith(lib) && /[./:]/.test(from[lib.length]));

/** Types whose values are a request, and which of the tables above has its words: by the library the type is from. */
export const REQUESTS = {
  express: { Request: 'express' }, 'express-serve-static-core': { Request: 'express' }, fastify: { FastifyRequest: 'fastify' }, koa: { Request: 'koa', Context: 'koa' }, 'next/server': { NextRequest: 'next app' }, next: { NextApiRequest: 'next' },
  'jakarta.servlet.http': { HttpServletRequest: 'servlet', Part: 'upload' }, 'javax.servlet.http': { HttpServletRequest: 'servlet', Part: 'upload' }, 'org.springframework.web.reactive.function.server': { ServerRequest: 'webflux' }, 'org.springframework.web.multipart': { MultipartFile: 'upload' },
  'net/http': { Request: 'net/http' }, 'django.http': { HttpRequest: 'django' }, 'starlette.requests': { Request: 'fastapi' }, fastapi: { Request: 'fastapi', UploadFile: 'upload' }, 'Microsoft.AspNetCore.Http': { HttpRequest: 'aspnet', IFormFile: 'upload' },
};
