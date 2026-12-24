// Every element a file writes, with its exact place in the text: JSX, Vue and Svelte pages, HTML and Angular templates,
// those written inside a component's class too. What an element of the running page is made by can only be asked of the
// page itself (engine/components/marks.js); this says what there is to be made.
import { tagsOf } from './markup.mjs';
import { field, grammar, hasError, kids } from './parse.mjs';

const PAGES = /\.(vue|svelte|html?)$/i, CODE = /\.[mc]?[jt]sx?$/i;
export const writesElements = (path) => PAGES.test(path) || (CODE.test(path) && !/\.d\.[mc]?ts$/i.test(path));

/** The template an Angular component has in its own file: the text between the quotes of `template:` in `@Component({ ... })`. */
function template(n) {
  if (n.type !== 'pair' || field(n, 'key')?.text !== 'template') return null;
  const v = field(n, 'value'), call = n.parent?.parent?.parent;
  if (!/string$/.test(v?.type ?? '') || call?.type !== 'call_expression' || field(call, 'function')?.text !== 'Component') return null;
  return kids(v).some((x) => x.type === 'template_substitution') ? null : [v.startIndex + 1, v.endIndex - 1];
}

/** [{ tag, start, name }]: `start` is where its `<` stands, `name` where something more can be said of it, right behind its name (and the types it is given). */
export async function elementsOf(path, source) {
  const plain = ({ tag, offset }) => ({ tag, start: offset, name: offset + 1 + tag.length });
  if (PAGES.test(path)) return tagsOf(path, source).map(plain);
  if (!CODE.test(path) || !source.includes('<')) return [];
  const out = [], parse = await grammar(/\.[mc]?ts$/i.test(path) ? 'typescript' : 'tsx');
  const walk = (n) => {
    if (n.type === 'jsx_opening_element' || n.type === 'jsx_self_closing_element') { const as = field(n, 'name'); if (as) out.push({ tag: as.text, start: n.startIndex, name: (field(n, 'type_arguments') ?? as).endIndex }); }
    const own = template(n);
    if (own) out.push(...tagsOf('template.html', source, ...own).map(plain));
    else for (const c of kids(n)) walk(c);
  };
  // `&` and `<!--` in an attribute stop the grammar (ecma.mjs `read`)
  const calm = source.replace(/=\s*("[^"\n]*"|'[^'\n]*'|\{`[^`]*`\})/g, (m) => m.replace(/&|<!--|-->/g, (x) => '_'.repeat(x.length)));
  let broken = false;
  parse(source, (root) => { broken = hasError(root); if (!broken) walk(root); });
  if (broken) parse(calm, walk);
  return out;
}
