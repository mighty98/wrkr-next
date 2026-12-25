// Fix generation, per rule family. Each fixer looks at one finding (and the
// source it maps to) and returns:
//   mode 'auto'     a minimal edit whose result the check itself measures: a
//                   colour, a size, a focus outline, a tab order. When the edit
//                   is wrong the finding stays, so the proof (fix/prove.js) can fail
//   mode 'suggest'  the edit says what something means (a name, a picture's
//                   text, a language, the main part of the page). A second scan
//                   only sees that a text is there, never that it is right, so it
//                   is handed over with what it rests on and never applied
//   mode 'none'     no fixer for this rule
import { franc } from 'franc-min';
import { parseColor, colorsIn, sameColor, sameTint, seenOn, ratio, nearestPassing, formatLike, toHex } from './color.js';
import { selectorTargets } from './css.js';
import { lineOf, readTag } from './source.js';

export const FAMILIES = {
  name: ['axe/button-name', 'axe/link-name', 'axe/input-button-name', 'axe/aria-command-name', 'axe/svg-img-alt', 'axe/role-img-alt'],
  label: ['axe/label', 'axe/select-name', 'axe/label-title-only', 'wrkr/placeholder-only-label', 'wrkr/label-for-missing-control'],
  alt: ['axe/image-alt', 'axe/input-image-alt', 'axe/area-alt', 'wrkr/alt-is-filename', 'wrkr/alt-is-generic', 'wrkr/decorative-image-with-title'],
  contrast: ['axe/color-contrast', 'wrkr/contrast-on-pixels'],
  target: ['wrkr/target-too-small', 'axe/target-size'],
  focus: ['wrkr/focus-not-visible'],
  lang: ['axe/html-has-lang', 'axe/html-lang-valid'],
  autocomplete: ['wrkr/autocomplete-missing'],
  order: ['axe/tabindex', 'wrkr/positive-tabindex'],
  mismatch: ['axe/label-content-name-mismatch'],
  reach: ['ibm/widget_tabbable_exists'],
  structure: ['axe/landmark-one-main', 'axe/heading-order', 'wrkr/heading-level-skipped', 'axe/page-has-heading-one', 'axe/empty-heading', 'wrkr/main-heading-misplaced'],
};
export const familyOf = (rule) => Object.keys(FAMILIES).find((k) => FAMILIES[k].includes(rule)) ?? null;

// Does the check measure what the user gets? It says so itself, where it is written: what it read off the page and what the
// standard asks for. Then "the finding is gone" proves the fix. Every other check only sees that something is there: the
// words, the role or the language may be wrong and the finding is gone all the same.
export const measured = (f) => !!f.measure;

// Icon classes (fa-trash, bi-x): the part after the prefix names the picture that is drawn.
const ICON_PREFIX = /^(?:fa[srlbd]?|fa-solid|fa-regular|bi|icon|icons?|ti|ri|mdi|glyphicon|lucide|feather|la|ion|gg|ph|tabler|heroicon|hi|md|fi|ai|bx|bxs)-(.+)$/;
const humanize = (s) => s.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\b(icon|img|image|btn|button|nav|ico|svg|png|gif|jpg)\b/gi, '').replace(/\s+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase());

// ---- edits on a mapped tag --------------------------------------------------

const attrOf = (tag, name) => tag.attrs.find((a) => a.name === name);
const jsxName = (kind, name) => (kind === 'jsx' ? { for: 'htmlFor', class: 'className', tabindex: 'tabIndex' }[name] ?? name : name);
const safeValue = (v) => !/[{}"<>]/.test(v);

// Set a static attribute on the tag at `m` (a mapped location): replace the
// value when the attribute is written statically, insert it after the tag
// name otherwise. null when the attribute is bound to an expression.
export function setAttr(m, name, value) {
  const a = attrOf(m.tag, name);
  if (a?.bound) return null;
  if (a && a.vStart != null && a.quote) return { file: m.file, rel: m.rel, start: a.vStart, end: a.vEnd, text: value };
  if (a) return { file: m.file, rel: m.rel, start: a.start, end: a.end, text: `${jsxName(m.kind, name)}="${value}"` };
  return { file: m.file, rel: m.rel, start: m.tag.nameEnd, end: m.tag.nameEnd, text: ` ${jsxName(m.kind, name)}="${value}"` };
}

// Source between an opening tag and its closing tag (same name), bounded.
function innerSource(text, tag, max = 1500) {
  if (tag.selfClosing) return '';
  const name = tag.name;
  let depth = 1;
  const re = new RegExp(`<(/?)${name.replace(/[.]/g, '\\.')}(?=[\\s>/])`, 'g');
  re.lastIndex = tag.end;
  for (let m; (m = re.exec(text));) {
    if (m.index > tag.end + max) break;
    if (m[1]) { if (--depth === 0) return text.slice(tag.end, m.index); } else depth++;
  }
  return text.slice(tag.end, tag.end + max);
}

const result = (finding, family, mode, extra) => ({ fingerprint: finding.fingerprint, rule: finding.rule, family, mode, locator: finding.locator, pages: [...new Set(finding.occurrences.map((o) => o.page))], ...extra });
const where = (m) => m && m.status === 'mapped' ? { rel: m.rel, line: m.line, col: m.col } : null;
const mappingNote = (m) => (m.status === 'ambiguous' ? `${m.reason}: ${m.candidates.map((c) => `${c.rel}:${c.line}`).join(', ')}` : m.reason);

// ---- the fixers -------------------------------------------------------------

// What the source says happens on a click, as written there: the best evidence for a name that is
// in reach without following the code.
const clickOf = (tag) => tag.attrs.map((a) => a.raw).find((raw) => /^(?:on:?click|@click|v-on:click|\(click\))[\w.:-]*\s*=/i.test(raw ?? '')) ?? null;
const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 3)}...` : t);

function fixName(f, m, ctx) {
  if (m.status !== 'mapped') return result(f, 'name', 'suggest', { mapping: m, advice: `Give the control an accessible name (visible text or \`aria-label\`). Source not located: ${mappingNote(m)}.` });
  const inner = innerSource(m.text, m.tag);
  const cls = attrOf(m.tag, 'class')?.value ?? '';
  const tokens = [];
  // Icon classes on the element or inside it, icon components, ligature icons, sprite refs, icon image files.
  for (const c of `${cls} ${[...inner.matchAll(/class(?:Name)?="([^"]*)"/g)].map((x) => x[1]).join(' ')}`.split(/\s+/)) {
    const k = ICON_PREFIX.exec(c)?.[1];
    if (k && !/^(solid|regular|light|brands|lg|xs|sm|\d+x|fw|spin|outline|filled|round|sharp|link|button|btn|wrapper|wrap|container|small|large|only|inline|left|right)$/.test(k)) tokens.push({ token: k, how: `icon class \`${c}\`` });
  }
  // Generic icon components name the icon in a prop: <Fa icon={faGithub}/>,
  // <FontAwesomeIcon icon={faXmark}/>, <Icon icon="mdi:close"/>, <Icon name="close"/>.
  // (A static name only: icon={item.icon} says nothing.)
  const GENERIC = /^(Fa|FontAwesomeIcon|Icon|SvgIcon|Iconify|IconifyIcon|VueFeather|Ionicon)$/;
  for (const x of inner.matchAll(/<(Fa|FontAwesomeIcon|Icon|SvgIcon|Iconify|IconifyIcon|VueFeather|Ionicon)\b[^>]*?\s(?::?icon|:?name|type)=(?:"\{?\s*([\w:-]+)\s*\}?"|\{\s*([\w:-]+)\s*\})/g)) {
    const v = (x[2] ?? x[3]).replace(/^[\w-]+:/, '').replace(/^fa(?=[A-Z])/, '').replace(/([a-z\d])([A-Z])/g, '$1-$2').toLowerCase();
    if (v) tokens.push({ token: v, how: `icon \`${x[2] ?? x[3]}\` of \`<${x[1]}>\`` });
  }
  for (const x of inner.matchAll(/<([A-Z][A-Za-z0-9]*?)(?:Icon)?[\s/>]/g)) {
    if (GENERIC.test(x[1]) || GENERIC.test(`${x[1]}Icon`)) continue;
    const raw = x[1].replace(/^Icon/, '').replace(/(Outline|Solid|Filled|Rounded|Mini|\d+)$/, '');
    const k = raw.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
    if (k) tokens.push({ token: k, how: `icon component \`<${x[1]}${x[0].includes('Icon') ? '' : ''}>\`` });
  }
  for (const x of inner.matchAll(/<(?:mat-icon|(?:span|i)[^>]*(?:material-icons|material-symbols[\w-]*))[^>]*>\s*([a-z_]+)\s*</g)) tokens.push({ token: x[1].replace(/_/g, '-'), how: `icon ligature \`${x[1]}\`` });
  for (const x of inner.matchAll(/<use[^>]*href="[^"#]*#(?:icon-)?([\w-]+)"/g)) tokens.push({ token: x[1], how: `sprite \`#${x[1]}\`` });
  for (const x of inner.matchAll(/data-icon="([\w-]+)"/g)) tokens.push({ token: x[1], how: `data-icon \`${x[1]}\`` });
  for (const x of inner.matchAll(/<img[^>]*\ssrc="([^"]+)"/g)) tokens.push({ token: x[1].split('/').pop().replace(/\.\w+$/, '').replace(/^(icon|ico|nav|btn)[-_]/, '').toLowerCase().replace(/_/g, '-'), how: `image \`${x[1]}\`` });
  // None of this says what the control does: an icon says what is drawn (a minus removes a row here
  // and lowers a number there). So no name is written from it; it is shown to whoever names it.
  const title = attrOf(m.tag, 'title');
  const href = attrOf(m.tag, 'href');
  const click = clickOf(m.tag), did = ctx.pressed(f);
  const seen = [
    ...(did?.effect?.length ? [`pressed twice in a copy of the app, both times it ${did.effect.join('; ')}`] : did?.effect ? ['pressed in a copy of the app, nothing was seen to happen'] : did?.why ? [`what it does was not seen in a copy of the app (${did.why})`] : []),
    ...(title && !title.bound && title.value?.trim() ? [`its source has \`title="${title.value.trim()}"\`, which does not reach the page as a name`] : []),
    ...(click ? [`a click runs \`${cut(click.replace(/\s+/g, ' '), 120)}\``] : []),
    ...(href && !href.bound && href.value && !/^(#|javascript:)/.test(href.value) ? [`it leads to \`${href.value}\``] : []),
    ...(tokens[0] ? [`the picture inside it is the ${tokens[0].how}, which says what is drawn, not what the control does`] : []),
  ];
  return result(f, 'name', 'suggest', { at: where(m), mapping: m, advice: `Name it after what it does, with visible text or an \`aria-label\`. ${seen.length ? `What is known of it: ${seen.join('; ')}.` : 'Nothing written at this place says what that is.'}` });
}

function fixLabel(f, m, ctx) {
  if (f.rule === 'axe/label-title-only' || f.rule === 'wrkr/placeholder-only-label') {
    return result(f, 'label', 'suggest', { at: where(m), mapping: m, advice: 'Add a visible `<label for>` with the same words as the title/placeholder; the placeholder can stay as an example.' });
  }
  if (m.status !== 'mapped') return result(f, 'label', 'suggest', { mapping: m, advice: `Associate a visible \`<label>\` with the field. Source not located: ${mappingNote(m)}.` });
  // An orphan <label> right before the field (no `for`, no control inside): associate it.
  const before = m.text.slice(Math.max(0, m.tag.start - 600), m.tag.start);
  const labels = [...before.matchAll(/<label\b/g)];
  const last = labels.at(-1);
  if (last) {
    const lStart = m.tag.start - before.length + last.index;
    const ltag = readTag(m.text, lStart);
    const between = m.text.slice(ltag?.end ?? lStart, m.tag.start);
    const labelText = between.split('</label>')[0].replace(/<[^>]*>/g, '').replace(/\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim();
    const otherControl = /<(input|select|textarea)\b/i.test(between);
    const forAttr = ltag && attrOf(ltag, 'for');
    if (ltag && !otherControl && between.includes('</label>') && labelText && !(forAttr && !forAttr.bound && forAttr.value)) {
      const idAttr = attrOf(m.tag, 'id');
      if (idAttr?.bound || forAttr?.bound) return result(f, 'label', 'suggest', { at: where(m), mapping: m, advice: `Connect the label "${labelText}" just before the field to it: the id is computed, so set the label's \`for\` from the same value.` });
      // A new id must be unique: not usable when this source renders several fields.
      if (!idAttr && ctx.renders(m) > 1) return result(f, 'label', 'suggest', { at: where(m), mapping: m, advice: `The label "${labelText}" sits just before the field but this markup renders ${ctx.renders(m)} fields, so a fixed id would be duplicated. Generate a per-instance id (e.g. React \`useId\`) and set it as \`id\` and the label's \`for\`.` });
      const id = idAttr?.value || ctx.freshId(attrOf(m.tag, 'name')?.value || labelText, m);
      const lm = { ...m, tag: ltag };
      const edits = [setAttr(lm, 'for', id), ...(idAttr ? [] : [setAttr(m, 'id', id)])];
      // (Nearness only: in `[ ] Remember me   E-mail [   ]` the label before the field is the checkbox's.)
      return result(f, 'label', 'suggest', { at: where(m), mapping: m, edits, advice: `Connect the label "${labelText}" to this field, if it is this field's. It rests only on where the label stands: the last one before the field, connected to nothing.`, change: `<label for="${id}"> ↔ id="${id}"` });
    }
  }
  const name = attrOf(m.tag, 'name')?.value;
  const draft = name ? humanize(name) : '';
  return result(f, 'label', 'suggest', { at: where(m), mapping: m, advice: `Add a visible \`<label for>\` for this field (no unattached label is written next to it).${draft ? ` Its name suggests "${draft}"; check the wording.` : ''}` });
}

function fixAlt(f, m) {
  if (f.rule !== 'axe/image-alt') {
    const advice = {
      'axe/input-image-alt': 'Give the image button an `alt` that names its action, e.g. `alt="Search"`.',
      'axe/area-alt': 'Give each `<area>` an `alt` naming its destination.',
      'wrkr/alt-is-filename': 'Replace the file name with text that says what the image shows, or `alt=""` if it is decorative.',
      'wrkr/alt-is-generic': 'Replace the generic word with what the image shows, or `alt=""` if it is decorative.',
      'wrkr/decorative-image-with-title': 'Decide: if the image carries meaning, move the title into `alt`; if it is decorative, remove the title.',
    }[f.rule];
    return result(f, 'alt', 'suggest', { at: where(m), mapping: m, advice });
  }
  if (m.status !== 'mapped') return result(f, 'alt', 'suggest', { mapping: m, advice: `Add \`alt\`: what the image conveys, or \`alt=""\` if decorative. Source not located: ${mappingNote(m)}.` });
  return result(f, 'alt', 'suggest', { at: where(m), mapping: m, advice: 'Look at the picture where it stands: write what it tells the reader there, or `alt=""` if it adds nothing to the words around it. Nobody looked at it here, and its file name does not say which it is.' });
}

export function isLarge(styles) {
  const px = parseFloat(styles['font-size']);
  const w = parseInt(styles['font-weight'], 10) || 400;
  return px >= 24 || (px >= 18.66 && w >= 700);
}

function fixContrast(f, m, ctx) {
  // (A question, and not a fault that was measured: a sign that is hard to see, or a text nobody could measure. What is known goes with it.)
  if (f.kind !== 'fail') return result(f, 'contrast', 'suggest', { at: where(m), mapping: m, advice: `${[...new Set(f.occurrences.flatMap((o) => o.details ?? []))].join(' ') || 'Its contrast could not be told'}. Look at it where it stands.` });
  const st = f.evidence?.styles ?? {};
  const fg = parseColor(st.color);
  const probe = ctx.probe(f);
  const bg = probe?.bg;
  if (!fg || parseFloat(st.opacity ?? '1') < 1) return result(f, 'contrast', 'suggest', { at: where(m), mapping: m, advice: 'The text is made translucent by `opacity`; give it an opaque colour with at least 4.5:1 against its background instead.' });
  if (!bg) return result(f, 'contrast', 'suggest', { at: where(m), mapping: m, advice: `The background could not be measured as one colour (${probe?.why ?? 'element not found again'}); pick a text colour with at least ${isLarge(st) ? 3 : 4.5}:1 against it.` });
  const target = isLarge(st) ? 3 : 4.5;
  // Where is the colour written? The browser said which one counts here (places.js): a style of the element or of one around
  // it, or a declaration, and of the names in that the one that holds.
  const col = ctx.colour(f);
  const written = (x) => {
    const ca = attrOf(x.tag, 'color');
    if (ca && !ca.bound && sameColor(parseColor(ca.value), fg)) return { file: x.file, rel: x.rel, start: ca.vStart, end: ca.vEnd, original: ca.value, how: `the \`color\` attribute at ${x.rel}:${x.line}` };
    const sa = attrOf(x.tag, 'style'), d = sa && !sa.bound && /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(sa.value), c = d && colorsIn(d[1]).find((y) => sameColor(y.color, fg));
    if (!c) return null;
    const at = sa.vStart + d.index + d[0].indexOf(d[1]) + c.start;
    return { file: x.file, rel: x.rel, start: at, end: at + c.text.length, original: c.text, how: `the inline style at ${x.rel}:${x.line}` };
  };
  const declared = ({ sheet: sh, rule: r, decl: d }, seen = new Set()) => {
    const c = colorsIn(d.value).find((x) => sameColor(x.color, fg)), token = d.prop.startsWith('--') ? d.prop : null;
    if (c) return { file: sh.file, rel: sh.rel, start: d.vStart + c.start, end: d.vStart + c.end, original: c.text, color: c.color, token, how: token ? `the token \`${token}\` in ${sh.rel}:${lineOf(sh.text, d.start).line}` : `\`${r.selector} { color }\` in ${sh.rel}:${lineOf(sh.text, d.start).line}` };
    for (const [, name] of d.value.matchAll(/var\(\s*(--[\w-]+)/g)) if (col.tokens[name] && !seen.has(name)) { const o = declared(col.tokens[name], seen.add(name)); if (o) return o; }
    return null;
  };
  const o = col?.inline?.own.length ? written(ctx.index.at(col.inline.own[0])) : col?.decl ? declared(col) : null;
  // (A translucent colour: from what it looks like on this background, written as an opaque one.)
  const shown = seenOn(fg, bg), best = nearestPassing(shown, bg, target);
  if (!o || !best) {
    const why = !col ? (m.reason ?? 'its page was not opened with marks in the source') : col.inline || col.decl ? `it is put together where it is written${col.decl ? ` (\`${col.rule.selector} { color: ${col.decl.value || '...'} }\` in ${col.sheet.rel})` : ''}` : `no line we read sets it, so it may be a library's style or the browser's own.${ctx.notRead()}`;
    return result(f, 'contrast', 'suggest', { at: where(m), mapping: m, advice: `${best ? `Use ${toHex(best.color)} (same hue, ${best.ratio.toFixed(2)}:1 on ${toHex(bg)})` : `No colour of this hue reaches ${target}:1 on ${toHex(bg)}`}${o ? '' : `; where the colour ${toHex(fg)} is written is not known: ${why}`}`.replace(/\.?$/, '.') });
  }
  // A named colour belongs to the design: a new value changes every place that uses it, on pages and in states nobody measured
  // here. And another of the project's names that can be read may be the same colour and mean something else, a border or the
  // main text. Both are somebody's decision: the names that hold here are said with what they are used for.
  if (o.token) {
    const steps = ctx.colours(f).filter((t) => t.name !== o.token && sameTint(shown, t.color)).map((t) => ({ ...t, r: ratio(t.color, bg) })).filter((t) => t.r >= target);
    return result(f, 'contrast', 'suggest', { at: where(m), mapping: m, suggestedChange: `${o.original} → ${formatLike(o.original, best.color)}`, advice: `The colour comes from the token \`${o.token}\`. ${steps.length ? `The project has the same colour in a step that can be read here: ${steps.map((t) => `\`${t.name}\` (${t.original}, ${t.r.toFixed(2)}:1, used for ${ctx.uses(t.name).join(', ') || 'nothing yet'})`).join(', ')}; whether it is meant for this text, its colour does not say. Else give` : 'Give'} this text a colour of its own: the nearest that can be read is ${toHex(best.color)} (${best.ratio.toFixed(2)}:1 on ${toHex(bg)}). A new value for \`${o.token}\` would change everything that uses it.` });
  }
  return result(f, 'contrast', 'auto', {
    at: where(m), edits: [{ file: o.file, rel: o.rel, start: o.start, end: o.end, text: formatLike(o.original, best.color), contrast: { fg: shown, bg, target, original: o.original } }], promise: best.color,
    basis: `${o.how}; ${ratio(shown, bg).toFixed(2)}:1 → ${best.ratio.toFixed(2)}:1 on ${toHex(bg)} (hue and saturation kept, lightness moved ${(best.delta * 100).toFixed(1)}%)`,
    change: `${o.original} → ${formatLike(o.original, best.color)}`,
  });
}

function fixTarget(f, m, ctx) {
  if (m.status !== 'mapped') return result(f, 'target', 'suggest', { mapping: m, advice: `Make the target at least 24 × 24 CSS px (padding counts). Source not located: ${mappingNote(m)}.` });
  const inline = /^inline$/.test(f.evidence?.styles?.display ?? '');
  const decls = [['min-width', '24px'], ['min-height', '24px'], ...(inline ? [['display', 'inline-flex'], ['align-items', 'center'], ['justify-content', 'center']] : [])];
  const el = ctx.element(f, m);
  // A class rule for this element (no pseudo-class, single compound): the component's own style.
  // Or a descendant rule (`.pager a`) whose ancestor classes are written
  // around the element in its source file.
  const before = m.text.slice(Math.max(0, m.tag.start - 3000), m.tag.start);
  const ancestorsOk = (sel) => sel.trim().split(/\s*[\s>]\s*/).slice(0, -1).every((c) => [...c.matchAll(/\.([\w-]+)/g)].every((x) => new RegExp(`class(Name)?="[^"]*\\b${x[1]}\\b`).test(before)) && /\./.test(c));
  const rules = [];
  for (const sh of ctx.sheets) for (const r of sh.rules) {
    const sel = r.selector.trim();
    if (/[:+~,]/.test(sel) || !selectorTargets(sel, el)) continue;
    if (/^\.[\w-]+$/.test(sel) || (/^[\w.-]+(\s*>?\s*[\w.-]+)+$/.test(sel) && ancestorsOk(sel))) rules.push({ sh, r });
  }
  if (rules.length === 1) {
    const { sh, r } = rules[0];
    const have = new Set(r.decls.map((d) => d.prop));
    const add = decls.filter(([p]) => !have.has(p) && !(p !== 'min-width' && p !== 'min-height' && have.has('display')));
    if (have.has('width') || have.has('height') || have.has('min-width') || have.has('min-height')) return result(f, 'target', 'suggest', { at: where(m), mapping: m, advice: `\`${r.selector}\` in ${sh.rel} already sets a size; raise it to at least 24 × 24 px.` });
    const last = r.decls.at(-1);
    const needsSemi = last && !/;\s*$/.test(sh.text.slice(last.start, r.close));
    const spaced = !needsSemi && /\s$/.test(sh.text.slice(0, r.close));
    const text = `${needsSemi ? ';' : ''}${spaced ? '' : ' '}${add.map(([p, v]) => `${p}: ${v};`).join(' ')} `;
    return result(f, 'target', 'auto', { at: where(m), edits: [{ file: sh.file, rel: sh.rel, start: r.close, end: r.close, text }], basis: `the element's class rule \`${r.selector}\` in ${sh.rel}`, change: add.map(([p, v]) => `${p}: ${v}`).join('; ') });
  }
  // Otherwise an inline style on the element.
  const sa = attrOf(m.tag, 'style');
  if (m.kind === 'jsx') {
    if (sa) return result(f, 'target', 'suggest', { at: where(m), mapping: m, advice: 'Add `minWidth: 24, minHeight: 24` to the element\'s style.' });
    const obj = decls.map(([p, v]) => `${p.replace(/-(\w)/g, (_, c) => c.toUpperCase())}: '${v}'`).join(', ');
    return result(f, 'target', 'auto', { at: where(m), edits: [{ file: m.file, rel: m.rel, start: m.tag.nameEnd, end: m.tag.nameEnd, text: ` style={{ ${obj} }}` }], basis: 'inline style on the element (no class rule of its own)', change: decls.map(([p, v]) => `${p}: ${v}`).join('; ') });
  }
  if (sa?.bound) return result(f, 'target', 'suggest', { at: where(m), mapping: m, advice: 'The style is bound to an expression; add `min-width: 24px; min-height: 24px` to it.' });
  const css = decls.map(([p, v]) => `${p}: ${v}`).join('; ');
  const edit = sa ? { file: m.file, rel: m.rel, start: sa.vEnd, end: sa.vEnd, text: `${/;\s*$/.test(sa.value) || !sa.value.trim() ? '' : ';'} ${css}` } : setAttr(m, 'style', css);
  return result(f, 'target', 'auto', { at: where(m), edits: [edit], basis: 'inline style on the element (no class rule of its own)', change: css });
}

const OUTLINE_OFF = (d) => (d.prop === 'outline' && /^(none|0|0px)(\s*!important)?$/i.test(d.value.trim())) || (d.prop === 'outline-style' && /^none/i.test(d.value)) || (d.prop === 'outline-width' && /^0(px)?/i.test(d.value));

function fixFocus(f, m, ctx) {
  const el = ctx.element(f, m);
  const hits = [];
  for (const sh of ctx.sheets) for (const r of sh.rules) {
    const off = r.decls.find(OUTLINE_OFF);
    if (!off) continue;
    const universal = /(^|,)\s*(\*|)\s*:focus\b/.test(r.selector) || r.selector.trim() === '*';
    if (universal || selectorTargets(r.selector, el)) hits.push({ sh, r, off, universal });
  }
  if (!hits.length) return result(f, 'focus', 'suggest', { at: where(m), mapping: m, advice: 'Focus is not visible but no `outline: none` that applies was found in the styles; give `:focus-visible` an outline or other indicator with 3:1 contrast.' });
  // Prefer a rule specific to the element over a universal reset.
  const pick = hits.find((h) => !h.universal) ?? hits[0];
  const { sh, r, off } = pick;
  const important = /!important/.test(off.value) ? ' !important' : '';
  const sel = r.selector.split(',').map((s) => {
    s = s.trim();
    return /:focus\b(?!-)/.test(s) ? s.replace(/:focus\b(?!-)/g, ':focus-visible') : `${s}:focus-visible`;
  }).join(', ');
  const nl = sh.text.includes('\r\n') ? '\r\n' : '\n';
  const indent = /([ \t]*)$/.exec(sh.text.slice(0, r.selStart))[1];
  const text = `${nl}${indent}${sel} { outline: 2px solid currentColor${important}; outline-offset: 2px; }`;
  return result(f, 'focus', 'auto', { at: where(m), edits: [{ file: sh.file, rel: sh.rel, start: r.close + 1, end: r.close + 1, text }], basis: `\`${r.selector} { ${off.prop}: ${off.value} }\` in ${sh.rel}:${lineOf(sh.text, off.start).line} removes the outline`, change: `${sel} { outline: 2px solid currentColor; outline-offset: 2px }` });
}

// franc's ISO 639-3 -> BCP 47 primary tags for the languages it is reliable on.
const ISO3 = { eng: 'en', fra: 'fr', deu: 'de', spa: 'es', ita: 'it', por: 'pt', nld: 'nl', swe: 'sv', dan: 'da', nob: 'nb', pol: 'pl', ces: 'cs', tur: 'tr', rus: 'ru', ukr: 'uk', jpn: 'ja', cmn: 'zh', kor: 'ko', arb: 'ar', hin: 'hi', fin: 'fi', hun: 'hu', ron: 'ro', ell: 'el', heb: 'he', ind: 'id', vie: 'vi', tha: 'th' };

function fixLang(f, m, ctx) {
  if (m.status !== 'mapped') return result(f, 'lang', 'suggest', { mapping: m, advice: `Add \`lang\` to \`<html>\`. Source not located: ${mappingNote(m)}.` });
  const h = m;
  const cur = attrOf(h.tag, 'lang');
  if (f.rule === 'axe/html-lang-valid' && cur && !cur.bound) {
    const fixed = cur.value.replace(/_/g, '-').replace(/^([a-z]{2,3})(-[a-z]{2})?$/i, (_, a, b) => `${a.toLowerCase()}${b ? b.toUpperCase() : ''}`);
    if (fixed !== cur.value && /^[a-z]{2,3}(-[A-Z]{2})?$/.test(fixed)) return result(f, 'lang', 'auto', { at: { rel: h.rel, line: h.line }, edits: [setAttr(h, 'lang', fixed)], basis: `\`${cur.value}\` is the same tag written in a non-BCP 47 form`, change: `lang="${fixed}"`, sameThing: true });
  }
  // One <html> (an SPA's index.html) serves every page it was found on: its
  // language is read from all their text, so one edit gets one decision
  // (not "en" from the home page and "too little text" from /login).
  const same = (ctx.findings ?? [f]).filter((g) => /html-has-lang|html-lang-valid/.test(g.rule)).filter((g) => { const x = ctx.locate(g); return x.file === h.file && x.tag?.start === h.tag.start; });
  const text = [...new Set((same.length ? same : [f]).map((g) => ctx.probe(g)?.text ?? ''))].join(' ').trim();
  const guess = text.length >= 200 ? franc(text, { minLength: 50 }) : 'und';
  const tag = ISO3[guess];
  // (Statistics of letters over a sample: often right, and nothing in a second scan would notice when not.)
  if (!tag || cur?.bound) return result(f, 'lang', 'suggest', { at: { rel: h.rel, line: h.line }, advice: `Add \`lang\` with the page's language to \`<html>\` in ${h.rel}${tag ? '' : ' (too little text to tell the language reliably)'}.` });
  return result(f, 'lang', 'suggest', { at: { rel: h.rel, line: h.line }, edits: [setAttr(h, 'lang', tag)], advice: `Add \`lang="${tag}"\` if that is the language of the page. It rests only on letter statistics (franc) over ${text.length} characters of its text.`, change: `<html lang="${tag}">` });
}

function fixStructure(f, m, ctx) {
  if (f.rule === 'axe/landmark-one-main') {
    return result(f, 'structure', 'suggest', { advice: 'Wrap the page\'s main content in `<main>`. Which part that is, nobody judged here.' });
  }
  const advice = {
    'axe/heading-order': 'Use the heading level that follows the outline (h2 under h1, h3 under h2…). Changing the level changes the outline, so a person must confirm it; style with CSS rather than picking levels by size.',
    'wrkr/heading-level-skipped': 'Use the heading level that follows the outline; a person must confirm the intended structure.',
    'axe/page-has-heading-one': 'Add one `<h1>` naming the page (its wording needs a person).',
    'axe/empty-heading': 'Put text in the heading or remove the heading element.',
    'wrkr/main-heading-misplaced': 'Put one `<h1>` naming the page at the start of the main content.',
  }[f.rule];
  return result(f, 'structure', 'suggest', { at: where(m), mapping: m, advice });
}

// Field name/type -> autocomplete token (WHATWG autofill field names).
const AUTOFILL = [[/^e-?mail/i, 'email'], [/^(tel|phone|mobile)/i, 'tel'], [/^(first|given)[-_]?name/i, 'given-name'], [/^(last|family|sur)[-_]?name/i, 'family-name'], [/^(full[-_]?)?name$/i, 'name'], [/^(zip|postal|postcode)/i, 'postal-code'], [/^(street|address)/i, 'street-address'], [/^country/i, 'country-name'], [/^(company|organi[sz]ation)/i, 'organization'], [/^(user[-_]?name|login)$/i, 'username'], [/^city$/i, 'address-level2']];

function fixAutocomplete(f, m) {
  if (m.status !== 'mapped') return result(f, 'autocomplete', 'suggest', { mapping: m, advice: 'If the field asks for the user\'s own data, add the matching `autocomplete` token.' });
  const type = attrOf(m.tag, 'type')?.value ?? '';
  const name = attrOf(m.tag, 'name')?.value ?? attrOf(m.tag, 'id')?.value ?? '';
  const token = type === 'email' ? 'email' : type === 'tel' ? 'tel' : AUTOFILL.find(([re]) => re.test(name))?.[1];
  const edit = token && setAttr(m, 'autocomplete', token);
  return result(f, 'autocomplete', 'suggest', { at: where(m), mapping: m, ...(edit ? { edits: [edit], change: `autocomplete="${token}"` } : {}), advice: `Only if the field asks for the user's own ${token ? `data (\`${token}\`)` : 'data'}: add the autocomplete token. Whether it does is a judgement, so this is not applied.` });
}

// Removes an attribute with the whitespace before it.
const dropAttr = (m, a) => {
  let start = a.start;
  while (start > m.tag.start && /\s/.test(m.text[start - 1])) start--;
  return { file: m.file, rel: m.rel, start, end: a.end, text: '' };
};
// A positive tabindex pulls the element ahead of the page's own order; 0 keeps it focusable in DOM
// order (the attribute keeps its syntax: tabindex="3", tabIndex={3}, :tabindex="3"). Never removed:
// a script may listen on an element whose tag shows no handler. A value that is not a literal
// number is a suggestion.
function fixOrder(f, m) {
  const advice = 'Use `tabindex="0"` (or none) and put the element where it belongs in the DOM; a positive tabindex jumps it ahead of everything else in the tab order.';
  if (m.status !== 'mapped') return result(f, 'order', 'suggest', { mapping: m, advice: `${advice} Source not located: ${mappingNote(m)}.` });
  const a = attrOf(m.tag, 'tabindex');
  const raw = a ? m.text.slice(a.start, a.end) : '';
  const lit = /^[:\w-]*tab[iI]ndex\s*=\s*(?:\{\s*)?["']?\s*(\d+)\s*["']?(?:\s*\})?$/.exec(raw);
  if (!lit || Number(lit[1]) <= 0) return result(f, 'order', 'suggest', { at: where(m), mapping: m, advice });
  const text = raw.replace(/\d+(?=\s*["'}]*\s*$)/, '0');
  return result(f, 'order', 'auto', { at: where(m), edits: [{ file: m.file, rel: m.rel, start: a.start, end: a.end, text }], basis: `\`${raw}\` puts the element ahead of the page's own order; 0 keeps it focusable where it is in the DOM`, change: text });
}

// A control taken out of the tab order (tabindex="-1"), or never in it. A slip, or how the widget works (a toolbar or a list that
// moves focus itself, a second link to the same place): the tag does not say which, so the page is walked with the keyboard (keys.js).
// What HTML puts into the tab order by itself needs no tabindex; anything else needs 0.
const OF_ITSELF = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary']);
function fixReach(f, m, ctx) {
  const seen = ctx.reach?.(f), way = 'Remove `tabindex="-1"` if keyboard users need this control. Leave it if the widget around it moves focus with the arrow keys, or if the same thing can be reached right beside it.';
  if (seen?.fault === false) return result(f, 'reach', 'suggest', { at: where(m), mapping: m, noFault: true, advice: `No fault, seen by walking the page with the keyboard: ${seen.why}.` });
  const said = !seen ? way : seen.fault ? `Walked with the keyboard: ${seen.why}.` : `Whether this is a fault nobody can tell yet: ${seen.why}. ${way}`;
  if (m.status !== 'mapped') return result(f, 'reach', 'suggest', { mapping: m, advice: `${said} Source not located: ${mappingNote(m)}.` });
  const a = attrOf(m.tag, 'tabindex'), raw = a ? m.text.slice(a.start, a.end) : '';
  if (!/^[:\w-]*tab[iI]ndex\s*=\s*(?:\{\s*)?["']?\s*-1\s*["']?(?:\s*\})?$/.test(raw)) return result(f, 'reach', 'suggest', { at: where(m), mapping: m, advice: seen?.fault ? `${said} It has to get into the tab order, and Enter and Space have to do there what a click does.` : said });
  const text = raw.replace('-1', '0'), edits = [OF_ITSELF.has(f.tag) ? dropAttr(m, a) : { file: m.file, rel: m.rel, start: a.start, end: a.end, text }], change = OF_ITSELF.has(f.tag) ? `remove ${raw}` : text;
  if (!seen?.fault) return result(f, 'reach', 'suggest', { at: where(m), mapping: m, edits, advice: said, change });
  // (Walked again after the repair: gone is only what the keyboard gets to then. index.js)
  return result(f, 'reach', 'auto', { at: where(m), edits, walked: true, basis: said, change, ...(seen.unseen && { review: true, advice: `${said} What ${seen.unseen} of the controls it gets to do was not seen: one of them may do the same.` }) });
}

// The element's own visible text from the scanned markup (the excerpt is the whole element).
export const visibleText = (excerpt = '') => excerpt.replace(/^<[^>]*>/, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

// An aria-label that does not contain the visible text replaces it as the name, so a voice user
// saying what they see misses. Taking it away fixes that and may lose what only it said ("Edit"
// labelled "Change address for Ana"), so it is a suggestion that shows both.
function fixMismatch(f, m) {
  const visible = visibleText(f.evidence?.excerpt);
  const quote = visible.length > 60 ? `${visible.slice(0, 57)}...` : visible;
  if (m.status !== 'mapped') return result(f, 'mismatch', 'suggest', { mapping: m, advice: `Start the accessible name with the visible text ("${quote}"), or drop the \`aria-label\` so the visible text is the name. Source not located: ${mappingNote(m)}.` });
  // Written on the element itself, or given to the part of the page it is drawn by.
  const site = [m, ...m.around].find((x) => attrOf(x.tag, 'aria-label')) ?? m;
  const a = attrOf(site.tag, 'aria-label');
  if (!a || !visible) return result(f, 'mismatch', 'suggest', { at: where(m), mapping: m, advice: `Start the accessible name with the visible text${visible ? ` ("${quote}")` : ''}; speech-input users say what they see.` });
  const raw = site.text.slice(a.start, a.end);
  const at = { rel: site.rel, ...lineOf(site.text, site.tag.start) };
  return result(f, 'mismatch', 'suggest', { at, mapping: m, drop: { ...dropAttr(site, a), line: at.line }, advice: `Either start \`${raw}\` with the visible text ("${quote}"), or remove it if that text alone says enough; speech-input users say what they see. Nobody judged whether it does.` });
}

const FIXERS = { reach: fixReach, mismatch: fixMismatch, order: fixOrder, autocomplete: fixAutocomplete, name: fixName, label: fixLabel, alt: fixAlt, contrast: fixContrast, target: fixTarget, focus: fixFocus, lang: fixLang, structure: fixStructure };

export function fixFinding(f, ctx) {
  const family = familyOf(f.rule);
  if (!family) return result(f, null, 'none', { advice: 'No fixer for this rule yet.' });
  const m = ctx.locate(f);
  const r = FIXERS[family](f, m, ctx);
  // (Applied only where the check says what it measured, where the edit says the same thing in the form the standard has for it, or where the page was walked before and is walked again after.)
  return r.mode !== 'auto' || measured(f) || r.sameThing || r.walked ? r : { ...r, mode: 'suggest', advice: `${r.basis}. The check does not say what it measured, so nothing would show whether this is right.` };
}
