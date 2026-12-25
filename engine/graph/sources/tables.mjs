// Where values come into a program, by the library that brings them: facts, like a type file. What is not here is not
// guessed at.

/** What each part of a request is, by what the frameworks call it on the request they hand over. */
export const PARTS = {
  body: 'body', rawBody: 'body', json: 'body', get_json: 'body', data: 'body', get_data: 'body', text: 'body', POST: 'form', form: 'form', formData: 'form', FILES: 'form', files: 'form', file: 'form', parts: 'form',
  query: 'query', args: 'query', GET: 'query', query_params: 'query', queryParams: 'query', searchParams: 'query', params: 'param', param: 'param', view_args: 'param',
  getParameter: 'query', getParameterValues: 'query', getParameterMap: 'query', getQueryString: 'query', getHeader: 'header', getHeaders: 'header', getCookies: 'cookie', getInputStream: 'body', getReader: 'body', getPart: 'form', getParts: 'form', getRequestURI: 'url', getRequestURL: 'url', getPathInfo: 'url', getOriginalFilename: 'form', getBytes: 'form',
  headers: 'header', header: 'header', META: 'header', cookies: 'cookie', cookie: 'cookie', COOKIES: 'cookie', signedCookies: 'cookie', url: 'url', originalUrl: 'url', nextUrl: 'url', path: 'url', hostname: 'header', host: 'header',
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

/** Types whose values are a request, for functions that are handed one. */
export const REQUESTS = {
  express: ['Request'], 'express-serve-static-core': ['Request'], fastify: ['FastifyRequest'], 'next/server': ['NextRequest'], next: ['NextApiRequest'],
  'jakarta.servlet.http': ['HttpServletRequest'], 'javax.servlet.http': ['HttpServletRequest'], 'org.springframework.web.reactive.function.server': ['ServerRequest'], 'org.springframework.web.multipart': ['MultipartFile'],
  'net/http': ['Request'], 'django.http': ['HttpRequest'], 'starlette.requests': ['Request'], fastapi: ['Request', 'UploadFile'], 'Microsoft.AspNetCore.Http': ['HttpRequest', 'IFormFile'],
};
