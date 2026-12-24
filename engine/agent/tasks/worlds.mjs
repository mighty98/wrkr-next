// Build a task world from a statemap run: its states.json and the session the
// map found (kept in its cache, <cache>/<sha256(app url)[0:12]>-session.json).
//
//   node engine/agent/tasks/worlds.mjs <name> <statemap out dir> [<statemap cache dir>]
//
// Writes engine/agent/tasks/worlds/<name>.json (see engine/agent/world.js).
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { worldFromStatemap } from '../world.js';

const [name, dir, cache = '.statemap-cache'] = process.argv.slice(2);
if (!name || !dir) { console.error('usage: worlds.mjs <name> <statemap out dir> [<cache dir>]'); process.exit(2); }
const sm = JSON.parse(readFileSync(join(dir, 'states.json'), 'utf8'));
const key = createHash('sha256').update(sm.app).digest('hex').slice(0, 12);
const sessFile = join(cache, `${key}-session.json`);
const session = existsSync(sessFile) ? JSON.parse(readFileSync(sessFile, 'utf8')) : {};
const world = worldFromStatemap(sm, session, { source: { dir, session: existsSync(sessFile) ? sessFile : null, made: new Date().toISOString() } });
const out = join(dirname(fileURLToPath(import.meta.url)), 'worlds', `${name}.json`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(world));
console.log(`${name}: ${world.states.length} states, ${Object.keys(world.shared).length} shared bodies, session ${JSON.stringify(world.session.forms)} -> ${out}`);
