// JavaScript and TypeScript: a name that a file uses and does not declare. It can still be there: another file may declare it for
// everybody, be taken in by a tool without an import (which declares it for the compiler) or, when the program runs, put it on the
// one object that all of them have. All of them have to write
// the name somewhere, so every file that writes it is looked at.
import { SOMEWHERE } from '../../everybody.mjs';
import { languageOf } from '../../load.mjs';
import { isMarkup } from '../../markup.mjs';
import { stop } from '../files.mjs';
import { NAMES, exportsOf, isModule, meaning, put, role } from './names.mjs';

/** What that object is called (ECMAScript, and what a page, a worker and Node call it). */
const GLOBAL = ['globalThis', 'window', 'self', 'global'];
/** The name of one of these is no name of the file. */
const MEMBERS = new Set(['method_definition', 'method_signature', 'abstract_method_signature', 'property_signature', 'public_field_definition', 'enum_body', 'enum_assignment']);
/** Text that is only text. */
const TEXT = new Set(['comment', 'html_comment', 'jsx_text', 'regex_pattern', 'regex_flags', 'statement_identifier']);
/** Whether there is such an object, and nothing else, is asked of it here. */
const ASKED = new Set(['if_statement.condition', 'ternary_expression.condition', 'binary_expression.left', 'binary_expression.right']);

export class Globals {
  constructor(names) { this.names = names; }

  /** Does nobody give this name to the file, which uses it at `node` without declaring it? Returns when it is so, or stops. */
  nobody(file, node, name) {
    const { files, runs, compiler } = this.names;
    if (SOMEWHERE.ecma.has(name)) stop(file, node, `whether ${name} is there hangs on where the file runs`);
    if (files.r.isTest(file.path)) stop(file, node, 'the tool that runs a test gives it words of its own');
    for (const u of node.around()) if (u.type === 'with_statement') stop(file, u, 'its object can give the name');
    // (to the compiler, what one file declares for everybody counts wherever that file is loaded)
    if (compiler) { for (const p of files.having(name)) if (languageOf(p) === 'ecma' && !isMarkup(p)) this.gives(this.names.file(p, file, node), name); return; }
    for (const n of file.written('eval', NAMES)) stop(file, n, 'it can make names while it runs');
    for (const p of files.having(name)) {
      if (isMarkup(p)) stop(file, node, `${p} writes ${name} too, and is not read closely enough`);
      if (languageOf(p) === 'ecma') runs.look(p, () => this.gives(this.names.file(p, file, node), name));
    }
    for (const word of GLOBAL) for (const p of files.having(word)) if (languageOf(p) === 'ecma') runs.look(p, () => this.computed(this.names.file(p, file, node), word));
  }
  /** Stops where a file may give the name to others without being asked for it. */
  gives(file, name) {
    const { compiler } = this.names;
    if (exportsOf(file).names.has(name)) stop(file, exportsOf(file).names.get(name)[0].node, `${name} is given here, and a tool can take it in without an import`);
    for (const n of file.root.all()) {
      if (!n.named || n.kids.length || n.text !== name || TEXT.has(n.type)) continue;
      const u = n.up, key = `${u.type}.${n.field}`;
      if (NAMES.has(n.type)) {
        const d = role(file, n);
        if (d && d !== 'use') { if ((d.scope.type === 'program' && !isModule(file)) || [...n.around()].some((x) => x.type === 'ambient_declaration' && x.has('global'))) stop(file, n, `${name} is declared for other files here`); }
        else if (!compiler && (key === 'assignment_expression.left' || key === 'augmented_assignment_expression.left') && !meaning(file, n, name, 'value').length) stop(file, n, `${name} is made for every file here`);
      } else if (compiler && n.type !== 'string_fragment') continue;   // (it is put there while the program runs)
      else if (key === 'member_expression.property') { if (put(file, u)) stop(file, u, `${u.text} is given a value here`); }
      else if (!MEMBERS.has(u.type)) stop(file, n, `${name} is written here, and can be put where every file finds it`);
    }
  }
  /** Stops where a file puts something on the global object by a name that is worked out while it runs, or hands the object on. */
  computed(file, word) {
    for (const n of file.written(word, NAMES)) {
      if (role(file, n) !== 'use' || meaning(file, n, word, 'value').length) continue;
      let x = n;
      while (/^(parenthesized|as|satisfies|non_null)_expression$/.test(x.up.type)) x = x.up;
      const key = `${x.up.type}.${x.field}`;
      if (key === 'member_expression.object' || ASKED.has(key) || (key === 'unary_expression.argument' && x.up.at('operator').text === 'typeof') || (key === 'subscript_expression.object' && !put(file, x.up))) continue;
      stop(file, x.up, `it can put any name where every file finds it`);
    }
  }
}
