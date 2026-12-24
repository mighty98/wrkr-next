"""Preserve the application's sitecustomize before installing the owned observer."""
import importlib.machinery
import importlib.util
import os
import sys
_root = os.path.dirname(__file__)
_paths = [value for value in sys.path if os.path.realpath(value or os.getcwd()) != os.path.realpath(_root)]
_prior = importlib.machinery.PathFinder.find_spec('sitecustomize', _paths)
if _prior and _prior.loader:
    _module = importlib.util.module_from_spec(_prior)
    sys.modules['sitecustomize'] = _module
    _prior.loader.exec_module(_module)
_spec = importlib.util.spec_from_file_location('worlds_source_observer', os.path.join(_root, 'worlds_source_observer.py'))
_observer = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_observer)
_observer.install()
