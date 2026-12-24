// "Import of X will fail" is told as certain, so it must be right both ways.
// The first and the third case are real false alarms from a benchmark (getsentry/sentry#67876, #77754).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';

/** The names the last file takes from others that do not have them. */
async function missing(files) {
  const g = await openGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  return g.proofs(Object.keys(files).at(-1)).loose.map((x) => `${x.name} ${x.line} ${x.to}`);
}

test('python: a name passed on by `from .provider import *` is there, one nobody defines is not', async () => {
  assert.deepEqual(await missing({
    'src/sentry/identity/github/__init__.py': 'from .provider import *  # noqa: F401,F403\n',
    'src/sentry/identity/github/provider.py': 'def get_user_info(t):\n    pass\n\nclass GitHubIdentityProvider(OAuth2Provider):\n    pass\n',
    'src/sentry/app.py': 'from sentry.identity.github import GitHubIdentityProvider, get_user_info\nfrom sentry.identity.github import (\n    get_user_info as g,  # the user\n    NotThere,\n)\nfrom sentry.identity.github import get_user_info, \\\n    GitHubIdentityProvider\n',
  }), ['NotThere 4 src/sentry/identity/github/__init__.py']);
});

test('python: a star brings what __all__ says, and no _private names', async () => {
  assert.deepEqual(await missing({
    'pkg/__init__.py': 'from .a import *\n', 'pkg/a.py': "__all__ = ['Public']\n\nclass Public: pass\nclass Hidden: pass\n",
    'lib/__init__.py': 'from .b import *\n', 'lib/b.py': 'def visible(): pass\ndef _private(): pass\n',
    'more/__init__.py': 'from .c import *\n', 'more/c.py': "__all__ = ['a'] + names()\n",
    'app.py': 'from pkg import Public\nfrom pkg import Hidden\nfrom lib import visible\nfrom lib import _private\nfrom more import anything\nfrom pkg.a import Hidden\n',
  }), ['Hidden 2 pkg/__init__.py', '_private 4 lib/__init__.py']);
});

test('python: chains of stars are followed; what comes from outside or is made while it runs is not judged', async () => {
  assert.deepEqual(await missing({
    's/__init__.py': 'from .model import *\nfrom .service import *\n', 's/model.py': 'class RpcIntegration(RpcModel):\n    pass\n', 's/service.py': 'from .impl import *\n', 's/impl.py': 'def deep(): pass\n',
    'ext/__init__.py': 'from django.db.models import *\n', 'dyn/__init__.py': 'def __getattr__(name):\n    return 1\n', 'glob.py': 'def fill():\n    globals()["x"] = 1\n', 'late.py': 'def start():\n    global conn\n    conn = 1\n',
    'app.py': 'from s import RpcIntegration, deep\nfrom ext import Model\nfrom dyn import anything\nfrom glob import x\nfrom late import conn\nfrom s import gone\n',
  }), ['gone 6 s/__init__.py']);
});

test('python: an import that may fail, or never runs, does not fail; one in a function does', async () => {
  assert.deepEqual(await missing({
    'a/__init__.py': '', 'a/b.py': 'X = 1\nif X:\n    Y = 2\nfor Z in []: pass\nwith open(X) as W: pass\n(P, Q) = 1, 2\nR: int = 3\n',
    'app.py': 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from a.b import t\ntry:\n    from a.b import fast\nexcept ImportError:\n    from a.b import slow\ndef f():\n    from a.b import c\nfrom a.b import X, Y, Z, W, P, Q, R, __doc__\n',
  }), ['c 9 a/b.py']);
});

test('python: a module is named from the file that asks or from the top; a file or a folder in a package is a name of it', async () => {
  assert.deepEqual(await missing({
    'a/__init__.py': '', 'a/e.py': '', 'a/b/__init__.py': '', 'a/b/d.py': 'one = 1\n', 'a/b/data/x.py': '', 'tools/utils.py': '',
    'a/b/c.py': 'from .d import one, two\nfrom ..e import three\nfrom . import d, data, nope\nfrom utils import elsewhere\n',
  }), ['two 1 a/b/d.py', 'three 2 a/e.py', 'nope 3 a/b/__init__.py']);
});
