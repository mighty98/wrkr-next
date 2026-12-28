// TypeScript, read a second time for what is about to be called certain.
import { deny, stop } from '../files.mjs';
import { Added } from './added.mjs';
import { Calls } from './calls.mjs';
import { Globals } from './globals.mjs';
import { fits } from '../../which/tsconfig.mjs';
import { NAMES, Names, fragment, isModule, meaning, role } from './names.mjs';
import { turned } from './turned.mjs';
import { Types } from './types.mjs';

export const grammars = ['typescript', 'tsx'];

export class Reader {
  constructor(files) {
    this.names = new Names(files); this.globals = new Globals(this.names);
    this.added = new Added(this.names); this.types = new Types(this.names, this.added); this.calls = new Calls(this.names, this.types);
  }

  // (each of them says yes, by the compiler or by what is there when the program runs, or stops: Names.asks)

  /** `shelf.far` on a line: has the shelf certainly no `far`? */
  absent(path, line, name) { return this.names.asks(path, (file) => this.lacks(file, line, name)); }
  lacks(file, line, name) {
    const all = [...file.root.all()].filter((n) => n.type === 'member_expression' && n.at('property').text === name && (n.at('property').line === line || n.line === line));
    if (!all.length) stop(file, { line }, `${name} is not found on this line`);
    silenced(file, line);
    for (const n of all) {
      if (name in Object.prototype) deny(file, n, `every object has ${name}`);
      const o = n.at('object'), l = o.type === 'identifier' ? this.names.behind(file, o, o.text, 'value') : [];
      if (l.length === 1 && l[0].module) { this.none(l[0].module, name); continue; }
      const v = this.types.value(file, n.at('object'));
      if (this.types.declared(v).has(name) || (v.static && name in Function.prototype)) deny(file, n, `${v.decl.name} has ${name}`);
      this.types.members(v);
      if (n.up.type === 'assignment_expression' && n.field === 'left') stop(file, n.up);
    }
    return true;
  }
  /** `pay(1)` on a line: are the arguments too few for every way in which it is declared? */
  misfit(path, line, name, given) { return this.names.asks(path, (file) => this.short(file, line, name, given)); }
  short(file, line, name, given) {
    const called = (n) => { const f = n.at('function') || n.at('constructor'); return f?.type === 'member_expression' ? f.at('property') : f; };
    const all = [...file.root.all()].filter((n) => (n.type === 'call_expression' || n.type === 'new_expression') && called(n)?.text === name && (called(n).line === line || n.line === line) && (n.at('arguments')?.parts.length || 0) === given);
    if (!all.length) stop(file, { line }, `${name} is not found on this line`);
    silenced(file, line);
    return all.every((n) => this.calls.short(file, n));
  }
  /** Does the file certainly not give this name to others? `asker`, `line` and `from`: who takes it, and by which address. */
  notGiven(path, name, asker, line, from) {
    return this.names.asks(asker || path, (file) => {
      if (asker) {
        silenced(file, line);
        // (what `require` gives can be anything to the compiler)
        if (!written(file, from).some((n) => STATEMENT.test(n.up.type))) this.names.unchecked();
        this.names.target(file, from, { line }, name);
      }
      return this.none(this.names.file(path), name);
    });
  }
  /** Is the file that `from` means certainly not there, wherever this file takes it in, and does the program not go on without it? */
  nowhere(path, line, from) { return this.names.asks(path, (file) => this.lost(file, line, from)); }
  lost(file, line, from) {
    const all = written(file, from), { files } = this.names, { addresses, tries } = files.r.langs.ecma;
    if (!all.length) stop(file, { line }, `'${from}' is not found`);
    silenced(file, line);
    if (!/^\.\.?(\/|$)/.test(from)) stop(file, all[0], `'${from}' can be a library, or an address that a tool knows`);
    for (const n of all) {
      // (the compiler says nothing about `import './pay'`, which takes no name, nor about `require`)
      if (STATEMENT.test(n.up.type) && n.field === 'source') { if (n.up.type === 'import_statement' && !n.up.parts.some((x) => x.type === 'import_clause')) this.names.unchecked(); continue; }
      const call = n.up.type === 'arguments' && n.up.parts.length === 1 ? n.up.up : null, by = call?.type === 'call_expression' ? call.at('function') : null;
      if (by?.type !== 'import' && !(by?.type === 'identifier' && by.text === 'require' && !meaning(file, by, 'require', 'value').length)) stop(file, n.up);
      if (by.type !== 'import') this.names.unchecked();
      const wild = by.type === 'import' && !/^(await_expression|arrow_function)$/.test(call.up.type) ? call.up : [...call.around()].find((u) => u.type === 'try_statement');
      if (wild) stop(file, wild, 'the program can go on without it');
    }
    // `declare module '*.svg'`: what no file is found for
    if (this.names.compiler) { this.added.unread(); for (const { said, path } of this.added.declared()) if (said.includes('*') && fits(said, from) !== null) stop({ path }, null, `it declares every '${said}'`); }
    turned(this.names, file, from, all[0]);
    files.lands('ecma', [], { from }, file, all[0]);
    for (const at of addresses(files.r, file.path, from)) for (const x of new Set([at, at.replace(/\.[mc]?jsx?$/, '')])) files.empty(file, all[0], x, [at, ...tries.map((e) => x + e)]);
    return true;
  }
  none(file, name) { this.added.given(file, name); return this.names.gone(file, name); }
  /** A bare name on a line: does nothing of the project stand behind it, neither in the file nor in what it is taken from? */
  unbound(path, line, name) { return this.names.asks(path, (file) => this.free(file, line, name)); }
  free(file, line, name) {
    const all = file.written(name, NAMES).filter((n) => n.line === line && role(file, n) === 'use');
    if (!all.length) stop(file, { line }, `${name} is not found on this line`);
    if (!isModule(file)) stop(file, file.root, 'the names of a script come from every script beside it');
    silenced(file, line);
    for (const n of all) {
      const l = ['value', 'type'].flatMap((space) => meaning(file, n, name, space));
      if (l.length) for (const d of l) this.none(...this.names.asked(file, d)); else this.globals.nobody(file, n, name);
    }
    return true;
  }
}
const STATEMENT = /^(import|export)_statement$/;
/** Every place where a file writes this address. */
const written = (file, from) => [...file.root.all()].filter((n) => fragment(n) === from);
/** Stops where the author tells the compiler to say nothing about a line (`@ts-ignore`, `@ts-expect-error`), or about the file: then more is known there than is written. */
function silenced(file, line) {
  const rows = file.root.text.split('\n');
  for (const n of file.keep('silenced', () => [...file.root.all()].filter((x) => !x.kids.length && x.text.includes('@ts-')))) {
    let next = n.line + n.text.split('\n').length;   // (what stands between is blank, or a comment again)
    while (next < line && /^\s*(\/\/.*)?$/.test(rows[next - 1])) next++;
    if (n.text.includes('@ts-nocheck') || next === line) stop(file, n, 'the compiler is told to say nothing about it');
  }
}
