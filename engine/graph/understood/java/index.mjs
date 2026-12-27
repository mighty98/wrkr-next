// Java, read a second time for what is about to be called certain.
import { deny, stop } from '../files.mjs';
import { local } from './names.mjs';
import { ENUM, OBJECT, Types } from './types.mjs';

export const grammars = ['java'];

export class Reader {
  constructor(files) { this.types = new Types(files); }

  /** `shelf.far()` on a line: has the shelf certainly no `far`? True, or a stop. */
  absent(path, line, name) {
    const { types } = this, file = types.file(path), all = [...file.root.all()].filter((n) => (n.type === 'method_invocation' ? n.at('name') : n.type === 'field_access' ? n.at('field') : null)?.text === name && ((n.at('name') || n.at('field')).line === line || n.line === line) && n.at('object'));
    if (!all.length) stop(file, { line }, `${name} is not found on this line`);
    for (const n of all) {
      const kind = n.type === 'method_invocation' ? 'method' : 'field';
      if (kind === 'method' && OBJECT.has(name)) deny(file, n, `every object has ${name}`);
      const o = n.at('object'), v = o.type === 'super' ? stop(file, o) : types.value(file, o);
      if (kind === 'method' && v.of.node.type === 'enum_declaration' && ENUM.has(name)) deny(file, n, `every enum has ${name}`);
      if (types.all(v.of, name, kind).length || (kind === 'field' && types.inner(v.of, name))) deny(file, n, `${name} is there`);
      types.lent(file, n, name, v.of);
    }
    return true;
  }
  /** `pay(1)` on a line: can no way in which it is declared take that many arguments? */
  misfit(path, line, name, given) {
    const { types } = this, file = types.file(path), called = (n) => n.at('name') || last(n.at('type'));
    const all = [...file.root.all()].filter((n) => (n.type === 'method_invocation' || n.type === 'object_creation_expression') && called(n)?.text === name && (called(n).line === line || n.line === line) && n.at('arguments').parts.length === given);
    if (!all.length) stop(file, { line }, `${name} is not found on this line`);
    for (const call of all) for (const f of call.type === 'method_invocation' ? types.methods(file, call) : this.made(types.type(file, call.at('type')))) if (this.takes(f, given)) deny(f.file, f.node, 'the arguments fit');
    return true;
  }
  takes({ file, node, none }, given) {
    if (none) return given === 0;
    if (node.type === 'formal_parameter' || node.type === 'spread_parameter') return given === 0;   // what a record gives by the name of a part of it
    let n = 0, more = false;
    for (const p of node.at('parameters').parts) {
      if (p.type === 'spread_parameter') more = true;
      else if (p.type === 'formal_parameter') n++;
      else if (p.type !== 'receiver_parameter') stop(file, p);
    }
    return more ? given >= n : given === n;
  }
  /** What a class is made with. */
  made(c) {
    this.types.marks(c);
    const all = this.types.body(c).filter((m) => m.type === 'constructor_declaration').map((node) => ({ file: c.file, node }));
    if (c.node.type === 'record_declaration') all.push(c);
    if (c.node.type === 'interface_declaration') return [{ ...c, none: true }];
    return c.node.type !== 'class_declaration' && c.node.type !== 'record_declaration' ? stop(c.file, c.node) : all.length ? all : [{ ...c, none: true }];
  }
  /** A bare name on a line: does nothing of the project stand behind it? */
  unbound(path, line, name) {
    const { types } = this, file = types.file(path), all = file.written(name, new Set(['identifier', 'type_identifier'])).filter((n) => n.line === line);
    if (!all.length) stop(file, { line }, `${name} is not found on this line`);
    for (const n of all) {
      const key = `${n.up.type}.${n.field}`;
      if (key === 'method_invocation.name') { if (n.up.at('object')) stop(file, n.up); if (OBJECT.has(name) || types.member(file, n, name, 'method') || types.taken(file, n, name).length) deny(file, n, `${name} is there`); continue; }
      if (n.type === 'identifier' && (local(file, n, name) || types.member(file, n, name, 'field'))) deny(file, n, `${name} is there`);
      if (n.up.type === 'import_declaration' || n.up.type === 'scoped_identifier') { if (types.type(file, n.up.type === 'scoped_identifier' ? n.up : n)) deny(file, n, `${name} is there`); } else if (types.named(file, n, name)) deny(file, n, `${name} is there`);
    }
    return true;
  }
}
/** The word of a type that names the class itself. */
function last(t) { return !t ? null : t.type === 'generic_type' ? last(t.parts[0]) : t.type === 'scoped_type_identifier' ? t.parts.at(-1) : t; }
