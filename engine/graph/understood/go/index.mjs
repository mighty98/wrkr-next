// Go, read a second time for what is about to be called certain.
import { deny, stop } from '../files.mjs';
import { NAMES, isGiven, role } from './names.mjs';
import { Packages, folder, namesOf } from './package.mjs';
import { Types } from './types.mjs';

export const grammars = ['go'];

export class Reader {
  constructor(files) { this.packages = new Packages(files); this.types = new Types(this.packages); }

  /** `shelf.Far` on a line: has the shelf, or the package, certainly no `Far`? True, or a stop. */
  absent(path, line, name) {
    const file = this.packages.file(path), all = [...file.root.all()].filter((n) => n.type === 'selector_expression' && n.at('field').text === name && (n.at('field').line === line || n.line === line));
    if (!all.length) stop(file, { line }, `${name} is not found on this line`);
    for (const n of all) {
      const o = n.at('operand'), pack = this.types.pack(file, o);
      if (pack) this.packages.written(pack.at);
      if (pack ? pack.tops.has(name) : this.types.select(this.types.asType(file, o) || this.types.value(file, o), name)) deny(file, n, `${name} is there`);
    }
    return true;
  }
  /** `pay(1)` on a line: can no way in which it is declared take that many arguments? */
  misfit(path, line, name, given) {
    const file = this.packages.file(path), called = (n) => { const f = n.at('function'); return f.type === 'selector_expression' ? f.at('field') : f; };
    const all = [...file.root.all()].filter((n) => n.type === 'call_expression' && called(n).text === name && (called(n).line === line || n.line === line) && n.at('arguments').parts.length === given);
    if (!all.length) stop(file, { line }, `${name} is not found on this line`);
    for (const call of all) {
      const args = call.at('arguments').parts, many = args.find((a) => a.type === 'variadic_argument') || (args.length === 1 && args[0].type === 'call_expression' ? args[0] : null);
      if (many) stop(file, many, 'it is not known how many arguments this is');
      const l = this.types.called(file, call.at('function'));
      if (l.type) stop(file, call);
      for (const f of l) if (this.takes(f, given - (f.first ? 1 : 0))) deny(f.file, f.node, 'the arguments fit');
    }
    return true;
  }
  takes({ file, node }, given) {
    let n = 0, more = false;
    for (const p of node.at('parameters').parts) {
      if (p.type === 'variadic_parameter_declaration') more = true;
      else if (p.type === 'parameter_declaration') n += namesOf(p).length || 1;
      else stop(file, p);
    }
    return more ? given >= n : given === n;
  }
  /** A bare name on a line: does nothing stand behind it, neither in the function nor in the package nor in the language? */
  unbound(path, line, name) {
    const file = this.packages.file(path), all = file.written(name, NAMES).filter((n) => n.line === line && role(file, n) === 'use');
    if (!all.length) stop(file, { line }, `${name} is not found on this line`);
    for (const n of all) {
      const { local, tops } = this.packages.meaning(file, n, name);
      if (local || tops || isGiven(name)) deny(file, n, `${name} is there`);
      this.packages.written(folder(file.path));
      if ((n.up.type === 'selector_expression' || n.up.type === 'qualified_type') && this.packages.imported(file, name, n)) deny(file, n, `${name} is a package`);
    }
    return true;
  }
}
