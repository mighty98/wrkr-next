// Python, read a second time for what is about to be called certain. (A method that a class does not have never is: a program can
// add it while it runs.)
import { posix } from 'node:path';
import { deny, stop } from '../files.mjs';
import { Calls } from './calls.mjs';
import { Modules } from './modules.mjs';
import { givenIn, meaning } from './names.mjs';

export const grammars = ['python'];
/** What every object has, and every class (`dir(object)` and `dir(type)`, data model 3.3). */
const EVERY = new Set(`__abstractmethods__ __annotations__ __base__ __bases__ __basicsize__ __call__ __class__ __delattr__ __dict__ __dictoffset__ __dir__ __doc__ __eq__ __flags__ __format__ __ge__ __getattribute__ __getstate__ __gt__ __hash__ __init__ __init_subclass__ __instancecheck__ __itemsize__ __le__ __lt__
  __module__ __mro__ __name__ __ne__ __new__ __or__ __prepare__ __qualname__ __reduce__ __reduce_ex__ __repr__ __ror__ __setattr__ __sizeof__ __str__ __subclasscheck__ __subclasses__ __subclasshook__ __text_signature__ __type_params__ __weakref__ __weakrefoffset__ mro`.split(/\s+/));

export class Reader {
  constructor(files) { this.modules = new Modules(files); this.calls = new Calls(this.modules); }

  /** `pay(1)` on a line: can the function certainly not be called like that? True, or a stop. */
  misfit(path, line, name) {
    const file = this.modules.file(path), called = (n) => { const f = n.at('function'); return f.type === 'attribute' ? f.at('attribute') : f; };
    const all = [...file.root.all()].filter((n) => n.type === 'call' && called(n).text === name && (called(n).line === line || n.line === line));
    if (all.length !== 1) stop(file, { line }, `${name} is called more than once here, or not at all`);
    const args = this.calls.args(file, all[0]);
    for (const f of this.calls.ways(file, all[0])) if (this.calls.takes(f, args)) deny(f.file, f.node, 'the arguments fit');
    return true;
  }
  /** Does the file certainly not give this name to `asker`, which takes it by the address `from`? */
  notGiven(path, name, asker, line, from) { if (from) { const { modules } = this; modules.files.one('python', { from, name }, modules.file(asker), { line }); } return this.modules.gone(this.modules.file(path), name, asker); }
  /** Is the file behind an import certainly not there, and does the program not go on without it? */
  nowhere(path, line, from, name, was) {
    const { modules } = this, { files } = modules, file = modules.file(path), all = [...file.root.all()].filter((n) => (n.type === 'import_statement' || n.type === 'import_from_statement') && n.line <= line && line < n.line + n.text.split('\n').length);
    if (!all.length) stop(file, { line }, 'the import is not found');
    for (const n of all) for (const u of n.around()) if (!/^(module|block|function_definition|class_definition|decorated_definition)$/.test(u.type)) stop(file, u, 'the program can go on without it');
    const at = was.replace(/\.py$/, '').replace(/\/__init__$/, '');
    if (from[0] !== '.') {
      // the first part of its address has to be of the project still: else a library can have the name
      const top = at.split('/').findIndex((_, i, l) => l.slice(i).join('.') === from || l.slice(i).join('.') === `${from}.${name}`), first = at.split('/').slice(0, top + 1).join('/');
      if (top < 0 || first === at || !files.known.has(`${first}/__init__.py`)) stop(file, all[0], `${from} can be a library`);
    }
    // each folder on the way can give the name itself, or look for files elsewhere
    for (let d = posix.dirname(at); files.known.has(`${d}/__init__.py`); d = posix.dirname(d)) {
      const init = modules.file(`${d}/__init__.py`, file, all[0]);
      modules.still(init);
      for (const n of init.written('__path__', new Set(['identifier']))) stop(init, n, 'it says itself where its files are');
    }
    files.empty(file, all[0], at, was);
    return true;
  }
  /** `shop.pay` on a line, where shop is a file: has it certainly no `pay`? */
  absent(path, line, name) {
    const file = this.modules.file(path), all = [...file.root.all()].filter((n) => n.type === 'attribute' && n.at('attribute').text === name && (n.at('attribute').line === line || n.line === line));
    if (!all.length) stop(file, { line }, `${name} is not found on this line`);
    for (const n of all) if (EVERY.has(name)) deny(file, n, `every object has ${name}`); else this.modules.gone(this.calls.value(file, n.at('object')).module || stop(file, n, 'a program can add it while it runs'), name, path);
    return true;
  }
  /** A bare name on a line: does nothing give it a value, in the file or in what it takes in as a whole? */
  unbound(path, line, name) {
    const file = this.modules.file(path), all = file.written(name, new Set(['identifier'])).filter((n) => n.line === line);
    if (!all.length) stop(file, { line }, `${name} is not found on this line`);
    for (const n of all) for (const d of meaning(file, n, name).length ? meaning(file, n, name) : givenIn(file, name).filter((x) => x.scope.type === 'module')) {
      if (d.how !== 'import') deny(file, d.at, `${name} is there`);
      const statement = [...d.node.around()].find((u) => u.type === 'import_from_statement') || stop(file, d.at, `${name} is a file`), own = d.node.type === 'aliased_import' ? d.node.at('name').text : d.node.text;
      return this.modules.gone(this.modules.target(file, { from: statement.at('module_name').text.replace(/\s+/g, ''), name: own }, d.at), own, path);
    }
    this.modules.still(file); this.modules.reached(file, name, path);
    for (const f of this.modules.stars(file)) if (this.modules.given(f, name, true, [file]).length) deny(file, null, `${name} is there`);
    this.modules.everybodys(file);
    return true;
  }
}
