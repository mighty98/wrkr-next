"""Compile and exercise only an owned dictionary in an isolated probe process."""
import base64
import hashlib
import importlib.util
import json
import os
import pathlib
import shlex
import shutil
import subprocess
import sys
import sysconfig
import tempfile

source = base64.b64decode(sys.argv[1], validate=True)
result = {'kind': 'PythonDictWatcherProbe', 'version': 1,
          'sourceDigest': 'sha256:' + hashlib.sha256(source).hexdigest(),
          'interpreter': {'implementation': sys.implementation.name, 'version': list(sys.version_info[:3]),
                          'abi': sysconfig.get_config_var('SOABI') or ''},
          'status': 'unsupported', 'reason': 'interpreter-unsupported',
          'applicationLifecycleAuthority': 'none', 'applicationWatcherInstalled': False,
          'mutationEventsObserved': False, 'watcherRemoved': False}

def run():
    if len(source) > 65536: raise ValueError('Probe source exceeds bound')
    if sys.implementation.name != 'cpython' or sys.version_info[:2] < (3, 12): return
    if sysconfig.get_config_var('Py_GIL_DISABLED'):
        result['reason'] = 'free-threaded-probe-unsupported'; return
    include = sysconfig.get_path('include')
    if not include or not os.path.isfile(os.path.join(include, 'Python.h')):
        result['reason'] = 'interpreter-headers-unavailable'; return
    command = shlex.split(sysconfig.get_config_var('LDSHARED') or '')
    if not command or not shutil.which(command[0]):
        result['reason'] = 'native-compiler-unavailable'; return
    with tempfile.TemporaryDirectory(prefix='pw-dictwatch-') as directory:
        root = pathlib.Path(directory); c = root / 'probe.c'; c.write_bytes(source)
        extension = root / ('_pw_dictwatch_probe' + (sysconfig.get_config_var('EXT_SUFFIX') or '.so'))
        args = command + shlex.split(sysconfig.get_config_var('CCSHARED') or '') + ['-I' + include, str(c), '-o', str(extension)]
        with open(root / 'compiler.log', 'wb') as log:
            try:
                completed = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=log, stderr=log, timeout=30, check=False)
            except subprocess.TimeoutExpired:
                result['reason'] = 'compiler-timeout'; return
        if completed.returncode:
            result['reason'] = 'native-build-unavailable'; return
        spec = importlib.util.spec_from_file_location('_pw_dictwatch_probe', extension)
        module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
        observed = module.probe()
        if observed != {'mutationEventsObserved': True, 'watcherRemoved': True}:
            result['reason'] = 'mutation-events-unavailable'; return
        result.update(status='available-in-isolated-probe', reason='owned-probe-passed', **observed)
try:
    run()
except Exception:
    result['reason'] = 'probe-error'
print(json.dumps(result, separators=(',', ':')), flush=True)
