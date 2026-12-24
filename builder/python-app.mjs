// A Django app run from its repository in the sandbox, mocked at its boundary
// (the server-app path for an app with no JavaScript build: every screen is a
// server response, engine/state/SERVER-APPS.md).
//   node builder/python-app.mjs <git-url> [name] [--port 4130] [--dir <subdir>]
//
// Phases, in gVisor like build.js:
//   install  network on: a virtualenv with the repository's requirements
//   prepare  network off: SECRET_KEY wrkr sets, a throwaway SQLite database
//            migrated by the app's own migrations and filled by its fixtures,
//            the static files collected
//   serve    on the internal network, published on 127.0.0.1 by the proxy
// The session: minted by the app's own Django (its session engine and
// SECRET_KEY) for a user of the throwaway database; the user is made there
// when the fixtures have none. No real account, no credentials typed.
// Routes: the app's own URL resolver, walked inside the container.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sh, docker, q, hostPath, toWsl, ROOT, WORK, LOGS, SANDBOX_NET, sandboxIp } from './build.js';
import { secrets } from './server-app.mjs';

const VENV = '/app/.wrkr/venv';
const PY = `${VENV}/bin/python`;

export function detectDjango(dir) {
  const read = (f) => { try { return readFileSync(join(dir, f), 'utf8'); } catch { return null; } };
  if (!existsSync(join(dir, 'manage.py'))) return null;
  const pyproject = read('pyproject.toml') ?? '';
  const pinned = (read('.python-version') ?? '').trim().match(/^3\.\d+/)?.[0];
  const floor = pyproject.match(/requires-python\s*=\s*["']>=\s*(3\.\d+)/)?.[1];
  const python = pinned ?? (floor && Number(floor.split('.')[1]) > 12 ? floor : '3.12');
  const install = existsSync(join(dir, 'requirements.txt')) ? `${VENV}/bin/pip install -q -r requirements.txt`
    : pyproject ? `${VENV}/bin/pip install -q .` : null;
  if (!install) throw new Error('no requirements.txt or pyproject.toml');
  return { python, install, why: pinned ? '.python-version' : floor ? `pyproject requires-python >=${floor}` : 'default' };
}

// Walk the app's URL resolver: every pattern as a path with :params.
const ROUTES_PY = `
import json, re
from django.urls import get_resolver, URLPattern, URLResolver
def conv(p):
    s = str(p.pattern)
    s = re.sub(r'<(?:\\w+:)?(\\w+)>', r':\\1', s)
    s = re.sub(r'\\(\\?P<(\\w+)>[^)]*\\)', r':\\1', s)
    return s.lstrip('^').rstrip('$').replace('\\\\Z', '').replace('\\\\', '')
def walk(ps, pre):
    for p in ps:
        if isinstance(p, URLResolver): yield from walk(p.url_patterns, pre + conv(p))
        elif isinstance(p, URLPattern): yield pre + conv(p)
out = sorted({'/' + r for r in walk(get_resolver().url_patterns, '') if not re.search(r'[()\\[\\]?*+|]', r)})
print(json.dumps(out))
`;

// Mint a session for a user of the throwaway database (made when none exists).
const SESSION_PY = `
import json
from importlib import import_module
from django.conf import settings
from django.contrib.auth import get_user_model, SESSION_KEY, BACKEND_SESSION_KEY, HASH_SESSION_KEY
U = get_user_model()
u = U.objects.filter(is_superuser=True, is_active=True).first() or U.objects.filter(is_active=True).first()
made = False
if u is None:
    f = U.USERNAME_FIELD
    kw = {f: 'wrkr@wrkr.invalid' if f == 'email' else 'wrkr'}
    if f != 'email' and 'email' in [x.name for x in U._meta.fields]: kw['email'] = 'wrkr@wrkr.invalid'
    u = U.objects.create_superuser(**kw, password=None)
    made = True
s = import_module(settings.SESSION_ENGINE).SessionStore()
s[SESSION_KEY] = u._meta.pk.value_to_string(u)
s[BACKEND_SESSION_KEY] = settings.AUTHENTICATION_BACKENDS[0]
s[HASH_SESSION_KEY] = u.get_session_auth_hash()
s.create()
print(json.dumps({'name': settings.SESSION_COOKIE_NAME, 'value': s.session_key, 'user': {'id': str(u.pk), 'name': u.get_username(), 'made': made}}))
`;

export function buildDjango(url, name, { port = 4130, dir = null } = {}) {
  const t0 = Date.now();
  const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
  const clone = `${WORK}/${name}`;
  const repo = dir ? `${clone}/${dir}` : clone;
  sh(`mkdir -p ${WORK} && (test -d ${clone}/.git || git clone -q --depth 1 ${q(url)} ${clone})`, { quiet: true });
  const d = detectDjango(hostPath(repo));
  if (!d) throw new Error('no manage.py: not a Django project');
  const image = `python:${d.python}-slim`;
  log(`django: ${image} (${d.why}); install ${d.install}`);
  const keys = secrets();
  const env = { ...keys, DJANGO_SECRET_KEY: keys.SECRET_KEY, PYTHONDONTWRITEBYTECODE: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1' };
  const repoMount = [repo, '/app'];
  const run = `${process.pid}-${t0.toString(36)}`;

  if (!existsSync(hostPath(`${repo}/.wrkr/venv/.installed`))) {
    log('install (network on)');
    docker(`wrkr-install-${name}-${run}`, image, { network: 'bridge', mounts: [repoMount, ['wrkr-cache-pip', '/root/.cache/pip']], log: `${LOGS}/${name}-install.log`, cmd: `mkdir -p /app/.wrkr && python -m venv ${VENV} && ${d.install} && touch ${VENV}/.installed` });
  }
  // The throwaway database: fresh each build, migrated, then the app's fixtures.
  log('prepare (network off): migrate, fixtures, static files');
  docker(`wrkr-prepare-${name}-${run}`, image, {
    network: 'none', env, mounts: [repoMount], log: `${LOGS}/${name}-prepare.log`,
    cmd: [`rm -f db.sqlite3`, `${PY} manage.py migrate --noinput`,
      `for f in $(find . -path ./.wrkr -prune -o -path '*/fixtures/*' \\( -name '*.json' -o -name '*.yaml' \\) -print); do ${PY} manage.py loaddata "$f" || exit 1; done`,
      `${PY} manage.py collectstatic --noinput >/dev/null 2>&1 || true`].join(' && '),
  });
  const container = `wrkr-serve-${name}`;
  sh(`docker network inspect ${SANDBOX_NET} >/dev/null 2>&1 || docker network create --internal --subnet 10.213.0.0/16 ${SANDBOX_NET} >/dev/null`, { quiet: true });
  sh(`mkdir -p ${ROOT}/bin && cp ${q(toWsl(new URL('./tcp-proxy.mjs', import.meta.url)))} ${ROOT}/bin/`, { quiet: true });
  // runserver --insecure serves static files as the app's templates name them.
  log(`serve: manage.py runserver on 127.0.0.1:${port}`);
  docker(container, image, { network: SANDBOX_NET, ip: sandboxIp(port), detach: true, env, mounts: [repoMount], cmd: `${PY} manage.py runserver 0.0.0.0:${port} --insecure --noreload` });
  const proxy = `wrkr-proxy-${name}`;
  sh(`docker rm -f ${proxy} >/dev/null 2>&1; docker create --restart unless-stopped --name ${proxy} --runtime=runsc --network bridge -p 127.0.0.1:${port}:${port}`
    + ` -v ${ROOT}/bin:/wrkr:ro node:22 node /wrkr/tcp-proxy.mjs ${port} ${sandboxIp(port)} ${port} >/dev/null`
    + ` && docker network connect ${SANDBOX_NET} ${proxy} && docker start ${proxy} >/dev/null`, { quiet: true });
  const status = sh(`for i in $(seq 60); do c=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${port}/); [ "$c" != 000 ] && { echo $c; exit 0; }; sleep 1; done; echo 000`, { quiet: true }).trim();
  if (status === '000') throw new Error(`nothing answered on 127.0.0.1:${port}; see docker logs ${container}`);
  log(`ready: HTTP ${status}`);
  const routes = JSON.parse(sh(`docker exec -w /app ${container} ${PY} manage.py shell -c ${q(ROUTES_PY)}`, { quiet: true }).trim().split('\n').pop());
  log(`${routes.length} routes from the app's URL resolver`);
  return {
    name, url: `http://127.0.0.1:${port}/`, framework: 'django', python: image,
    boundary: {
      container, db: null,
      seed: { how: "the app's own migrations and fixtures, in a throwaway SQLite database" },
      session: { lib: 'django.contrib.sessions', runner: 'python', script: SESSION_PY, how: "a session made by the app's own Django session engine (signed with its SECRET_KEY) for a user of the throwaway database" },
      routes, secrets: Object.keys(env),
    },
    seconds: (Date.now() - t0) / 1000,
  };
}

if (process.argv[1]?.endsWith('python-app.mjs')) {
  const args = process.argv.slice(2);
  const opt = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : null);
  const [url, name] = args.filter((a, i) => !a.startsWith('--') && !['--port', '--dir'].includes(args[i - 1]));
  try {
    console.log(JSON.stringify(buildDjango(url, name ?? url.split('/').pop(), { port: Number(opt('--port') ?? 4130), dir: opt('--dir') }), null, 2));
  } catch (e) { console.error(e.message); process.exit(1); }
}
