// Throwaway Postgres for a server app run from its repository, served on the
// Postgres wire protocol, so the app's own database client connects to it as
// it would to the owner's database. Nothing leaves the sandbox.
//   node builder/boundary-db.mjs <data-dir> [--port 5432] [--modules <dir>] [--engine postgres|pglite]
//
// Engines (both free):
//   postgres  the real server: embedded-postgres's relocatable binaries
//             (@embedded-postgres/linux-x64), run as an unprivileged user.
//             The default where the binaries are installed.
//   pglite    Postgres compiled to WebAssembly, in this process, behind
//             pglite-socket. One session multiplexed across connections:
//             measured to deadlock when an app holds a transaction open on one
//             connection while querying on others (next-learn's seed does), so
//             it is the fallback only.
//
// The app's database is the boundary wrkr mocks at: the app's own seed fills
// it, and a control file switches what the app gets back, for response
// variants of every screen:
//   data   the seeded database
//   empty  the same schema with every table emptied (a new account's screens)
//   down   every connection refused (the app's database-error screens)
// Write the mode to <data-dir>/mode; the applied mode is written to
// <data-dir>/mode.ack once open connections were closed (pooled connections
// would otherwise keep the old database).
//
// Clients that insist on TLS (postgres.js `ssl: 'require'`, as Vercel's
// templates configure it) get it: an SSLRequest is answered 'S' and the
// connection is wrapped in TLS with a self-signed certificate made at start
// (those clients don't verify it). Plain connections pass through.
//
// --modules: a directory whose node_modules holds the engine's packages (the
// sandbox installs them onto its tools volume).
import net from 'node:net';
import tls from 'node:tls';
import { execFileSync, spawn } from 'node:child_process';
import { chownSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, watchFile, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const dataDir = resolve(args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--')) ?? '.wrkr-db');
const port = Number(opt('--port', 5432));
const modules = resolve(opt('--modules', '.'));
const PG_NATIVE = join(modules, 'node_modules/@embedded-postgres/linux-x64/native');
const engineName = opt('--engine', existsSync(join(PG_NATIVE, 'bin/postgres')) ? 'postgres' : 'pglite');
const log = (s) => console.log(`[boundary-db] ${s}`);
mkdirSync(dataDir, { recursive: true });

// Self-signed certificate for clients that require TLS.
function certificate() {
  const key = join(dataDir, 'tls.key'), cert = join(dataDir, 'tls.crt');
  if (!existsSync(cert)) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-days', '3650', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  }
  return { key: readFileSync(key), cert: readFileSync(cert) };
}
let tlsOptions = null;
try { tlsOptions = certificate(); } catch (e) { log(`no openssl: TLS clients will fail (${e.message})`); }

// ---- Wire protocol bits ----
const SSL_REQUEST = 80877103, GSSENC_REQUEST = 80877104, PROTOCOL_3 = 196608;
// A StartupMessage: Int32 length, Int32 protocol, then key\0value\0 ... \0.
function startupParams(buf) {
  const out = {};
  const parts = buf.subarray(8, buf.length - 1).toString('utf8').split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) out[parts[i]] = parts[i + 1];
  return out;
}
function startupMessage(params) {
  const body = Buffer.from(`${Object.entries(params).map(([k, v]) => `${k}\0${v}\0`).join('')}\0`);
  const head = Buffer.alloc(8);
  head.writeInt32BE(8 + body.length, 0); head.writeInt32BE(PROTOCOL_3, 4);
  return Buffer.concat([head, body]);
}

// A minimal client (simple query protocol, trust auth) for the engine's own
// housekeeping: readiness, the empty copy.
function query(dbPort, database, sql) {
  return new Promise((done, fail) => {
    const s = net.connect(dbPort, '127.0.0.1');
    let buf = Buffer.alloc(0), sent = false, error = null;
    const rows = [];
    s.on('error', fail);
    // A server still starting up answers an error and closes, with no 'Z'.
    s.on('close', () => fail(new Error(error ?? 'connection closed')));
    s.setTimeout(30000, () => s.destroy(new Error('no answer in 30 s')));
    s.on('connect', () => s.write(startupMessage({ user: 'postgres', database })));
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 5) {
        const type = String.fromCharCode(buf[0]), len = buf.readInt32BE(1);
        if (buf.length < 1 + len) break;
        const msg = buf.subarray(5, 1 + len);
        buf = buf.subarray(1 + len);
        if (type === 'E') error = msg.toString('utf8').split('\0').find((f) => f.startsWith('M'))?.slice(1) ?? 'error';
        if (type === 'D') {
          const n = msg.readInt16BE(0); let o = 2; const row = [];
          for (let i = 0; i < n; i++) { const l = msg.readInt32BE(o); o += 4; row.push(l < 0 ? null : msg.subarray(o, o + l).toString('utf8')); o += Math.max(l, 0); }
          rows.push(row);
        }
        if (type === 'Z') {
          if (!sent && !error) {
            sent = true;
            const q = Buffer.from(`${sql}\0`); const h = Buffer.alloc(5); h.write('Q'); h.writeInt32BE(4 + q.length, 1);
            s.write(Buffer.concat([h, q]));
          } else { s.end(); return error ? fail(new Error(error)) : done(rows); }
        }
      }
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Engines: { port, emptyDatabase(): name | port, stop() } ----

async function postgresEngine() {
  const pgdata = join(dataDir, 'pg');
  const bin = (b) => join(PG_NATIVE, 'bin', b);
  const env = { ...process.env, LD_LIBRARY_PATH: join(PG_NATIVE, 'lib') };
  // Postgres refuses to run as root: run it as the image's unprivileged user.
  const asUser = process.getuid?.() === 0 ? { uid: 1000, gid: 1000 } : {};
  const own = (p) => { if (asUser.uid === undefined) return; chownSync(p, asUser.uid, asUser.gid); if (statSync(p).isDirectory()) for (const n of readdirSync(p)) own(join(p, n)); };
  if (!existsSync(join(pgdata, 'PG_VERSION'))) {
    mkdirSync(pgdata, { recursive: true });
    own(dataDir);
    execFileSync(bin('initdb'), ['-D', pgdata, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C'], { env, ...asUser, stdio: 'ignore' });
  } else own(pgdata);
  const internal = port + 1;
  let stopping = false;
  const pg = spawn(bin('postgres'), ['-D', pgdata, '-p', String(internal), '-k', '/tmp', '-c', 'listen_addresses=127.0.0.1', '-c', 'fsync=off', '-c', 'max_connections=200'], { env, ...asUser, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  pg.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
  pg.on('exit', (code) => { if (!stopping) { log(`postgres exited (${code}): ${stderr}`); process.exit(1); } });
  for (let i = 0; ; i++) {
    try { await query(internal, 'postgres', 'SELECT 1'); break; } catch (e) { if (i > 240) throw new Error(`postgres did not start: ${e.message}\n${stderr}`); await sleep(250); }
  }
  return {
    port: internal,
    async emptyDatabase() {
      // A copy of the seeded database (copying needs no session on it: the
      // front closed them), then every table emptied.
      for (let i = 0; ; i++) {
        try { await query(internal, 'template1', 'DROP DATABASE IF EXISTS wrkr_empty'); await query(internal, 'template1', 'CREATE DATABASE wrkr_empty TEMPLATE postgres'); break; } catch (e) { if (i > 40) throw e; await sleep(250); }
      }
      const tables = await query(internal, 'wrkr_empty', `SELECT quote_ident(schemaname) || '.' || quote_ident(tablename) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`);
      if (tables.length) await query(internal, 'wrkr_empty', `TRUNCATE ${tables.map((r) => r[0]).join(', ')} CASCADE`);
      return { database: 'wrkr_empty' };
    },
    async stop() { stopping = true; pg.kill('SIGINT'); await new Promise((r) => pg.once('exit', r)); },
  };
}

async function pgliteEngine() {
  const load = async (spec) => {
    const pkgDir = join(modules, 'node_modules', spec);
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    const entry = pkg.exports?.['.']?.import?.default ?? pkg.exports?.['.']?.import ?? pkg.module ?? pkg.main;
    return import(pathToFileURL(join(pkgDir, typeof entry === 'string' ? entry : entry.default)).href);
  };
  const { PGlite } = await load('@electric-sql/pglite');
  const { PGLiteSocketServer } = await load('@electric-sql/pglite-socket');
  // The contrib extensions apps create (CREATE EXTENSION ...).
  const extensions = {};
  for (const name of ['uuid_ossp', 'pgcrypto', 'citext', 'hstore', 'pg_trgm', 'ltree', 'fuzzystrmatch', 'unaccent']) {
    try { const m = await import(pathToFileURL(join(modules, 'node_modules/@electric-sql/pglite/dist/contrib', `${name}.js`)).href); extensions[name] = m[name] ?? Object.values(m)[0]; } catch {}
  }
  const serve = async (db) => {
    const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 32 });
    await server.start();
    return { db, server, port: server.server.address().port };
  };
  const seeded = await serve(await PGlite.create({ dataDir: join(dataDir, 'pgdata'), extensions }));
  let empty = null;
  return {
    port: seeded.port,
    async emptyDatabase() {
      if (!empty) {
        const copy = await PGlite.create({ loadDataDir: await seeded.db.dumpDataDir('none'), extensions });
        const t = await copy.query(`SELECT quote_ident(schemaname) || '.' || quote_ident(tablename) AS t FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`);
        if (t.rows.length) await copy.exec(`TRUNCATE ${t.rows.map((r) => r.t).join(', ')} CASCADE`);
        empty = await serve(copy);
      }
      return { port: empty.port };
    },
    async stop() { for (const b of [seeded, empty].filter(Boolean)) { try { await b.server.stop(); } catch {} try { await b.db.close(); } catch {} } },
  };
}

const engine = engineName === 'postgres' ? await postgresEngine() : await pgliteEngine();

// ---- Mode control ----
const modeFile = join(dataDir, 'mode');
let mode = 'data';
let route = { port: engine.port }; // where new connections go: { port, database? }
const open = new Set();
async function applyMode() {
  let want = 'data';
  try { want = readFileSync(modeFile, 'utf8').trim() || 'data'; } catch {}
  if (!['data', 'empty', 'down'].includes(want)) want = 'data';
  if (want !== mode) {
    mode = 'down'; // no new connections while switching
    for (const s of open) s.destroy();
    open.clear();
    route = want === 'empty' ? { port: engine.port, ...(await engine.emptyDatabase()) } : { port: engine.port };
    mode = want;
    log(`mode ${mode}`);
  }
  writeFileSync(`${modeFile}.ack`, mode);
}
// One change at a time, each reading the file afresh (making the empty copy
// takes seconds; a later write must win).
let applying = Promise.resolve();
const queueMode = () => (applying = applying.then(applyMode).catch((e) => log(`mode change failed: ${e.message}`)));
await queueMode();
watchFile(modeFile, { interval: 200 }, queueMode);

// ---- Front port ----
// Read the client's StartupMessage, point it at the current mode's database,
// then pipe both ways.
function relay(stream, initial, target) {
  let buf = initial;
  const up = net.connect(target.port, '127.0.0.1');
  up.on('error', () => stream.destroy());
  stream.on('error', () => up.destroy());
  stream.on('close', () => up.destroy());
  up.on('close', () => stream.destroy());
  const onData = (d) => {
    buf = Buffer.concat([buf, d]);
    if (buf.length < 8 || buf.length < buf.readInt32BE(0)) return;
    stream.off('data', onData);
    const len = buf.readInt32BE(0);
    let first = buf.subarray(0, len);
    if (target.database && buf.readInt32BE(4) === PROTOCOL_3) first = startupMessage({ ...startupParams(first), database: target.database });
    up.write(Buffer.concat([first, buf.subarray(len)]));
    stream.pipe(up).pipe(stream);
  };
  stream.on('data', onData);
  if (buf.length) onData(Buffer.alloc(0));
}

const front = net.createServer((client) => {
  if (mode === 'down') { client.destroy(); return; }
  open.add(client);
  client.on('close', () => open.delete(client));
  client.on('error', () => {});
  const target = route;
  let buf = Buffer.alloc(0);
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length < 8) return;
    const len = buf.readInt32BE(0), code = buf.readInt32BE(4);
    if (len === 8 && code === GSSENC_REQUEST) { client.write('N'); buf = buf.subarray(8); if (buf.length) onData(Buffer.alloc(0)); return; }
    client.off('data', onData);
    if (len === 8 && code === SSL_REQUEST) {
      if (!tlsOptions) { client.write('N'); relay(client, buf.subarray(8), target); return; }
      client.write('S');
      // Bytes after the request are the TLS handshake's: back onto the socket.
      if (buf.length > 8) client.unshift(buf.subarray(8));
      relay(new tls.TLSSocket(client, { isServer: true, ...tlsOptions }), Buffer.alloc(0), target);
      return;
    }
    relay(client, buf, target);
  };
  client.on('data', onData);
});
front.listen(port, '127.0.0.1', () => log(`listening on 127.0.0.1:${port} (${engineName}, data dir ${dataDir})`));

const stop = async () => {
  front.close();
  try { await engine.stop(); } catch {}
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
