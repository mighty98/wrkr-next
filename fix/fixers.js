// Fix generation, per rule family. Each fixer looks at one finding (and the
// source it maps to) and returns:
//   mode 'auto'     a minimal edit that is correct without knowing what the
//                   content means (a name taken from what the UI already
//                   shows, alt="" for a spacer, a colour moved to the nearest
//                   passing lightness, a min-size, a focus outline...);
//                   applied, then proven by re-measuring (fix/prove.js)
//   mode 'suggest'  needs a person: the edit (when there is one) or the
//                   advice is handed over, never applied
//   mode 'none'     no fixer for this rule
// No content is invented: where meaning has to be written (alt text of an
// informative image, a label nobody wrote), the result is a suggestion with
// the evidence, not an edit.
import { franc } from 'franc-min';
import { parseColor, colorsIn, sameColor, ratio, nearestPassing, formatLike, toHex, luminance } from './color.js';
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

// Icon names -> the action they show. Only icons whose meaning is the same
// wherever they appear; anything else (heart: like or favourite? star?) is a
// suggestion.
const ICONS = {
  search: 'Search', magnify: 'Search', 'magnifying-glass': 'Search', close: 'Close', x: 'Close', times: 'Close', xmark: 'Close', 'x-mark': 'Close', cross: 'Close',
  menu: 'Menu', bars: 'Menu', hamburger: 'Menu', 'list-ul': null, trash: 'Delete', 'trash-can': 'Delete', delete: 'Delete', bin: 'Delete',
  edit: 'Edit', pencil: 'Edit', pen: 'Edit', settings: 'Settings', cog: 'Settings', gear: 'Settings', plus: 'Add', add: 'Add',
  download: 'Download', upload: 'Upload', copy: 'Copy', clipboard: 'Copy', share: 'Share', home: 'Home', house: 'Home',
  'chevron-left': 'Previous', 'arrow-left': 'Previous', 'angle-left': 'Previous', prev: 'Previous', previous: 'Previous',
  'chevron-right': 'Next', 'arrow-right': 'Next', 'angle-right': 'Next', next: 'Next', play: 'Play', pause: 'Pause',
  refresh: 'Refresh', reload: 'Refresh', 'rotate-right': 'Refresh', print: 'Print', filter: 'Filter', logout: 'Sign out', 'sign-out': 'Sign out', login: 'Sign in', 'sign-in': 'Sign in',
  expand: 'Expand', collapse: 'Collapse', minus: 'Remove', remove: 'Remove', send: 'Send', save: 'Save', 'floppy-disk': 'Save',
};
const ICON_PREFIX = /^(?:fa[srlbd]?|fa-solid|fa-regular|bi|icon|icons?|ti|ri|mdi|glyphicon|lucide|feather|la|ion|gg|ph|tabler|heroicon|hi|md|fi|ai|bx|bxs)-(.+)$/;
// File names that say an image is layout, not content.
const DECORATIVE_FILE = /(?:^|[-_./])(spacer|blank|pixel|shim|transparent|clear|border|corner|divider|separator|bullet|bg|background|shadow|decor(?:ation)?|ornament|gradient|line|rule|dot|trans)(?:[-_.\d]|$)/i;

const humanize = (s) => s.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\b(icon|img|image|btn|button|nav|ico|svg|png|gif|jpg)\b/gi, '').replace(/\s+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase());

// ---- edits on a mapped tag --------------------------------------------------

const attrOf = (tag, name) => tag.attrs.find((a) => a.name === name);
const jsxName = (kind, name) => (kind === 'jsx' ? { for: 'htmlFor', class: 'className', tabindex: 'tabIndex' }[name] ?? name : name);
const safeValue = (v) => !/[{}"<>]/.test(v);

// Set a static attribute on the tag at `m` (a mapped location): replace the
// value when the attribute is written statically, insert it after the tag
// name otherwise. null when the attribute is bound to an expression.
function setAttr(m, name, value) {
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

function fixName(f, m) {
  if (m.status !== 'mapped') return result(f, 'name', 'suggest', { mapping: m, advice: `Give the control an accessible name (visible text or \`aria-label\`). Source not located: ${mappingNote(m)}.` });
  const title = attrOf(m.tag, 'title');
  const named = (label, source, mode = 'auto') => {
    const edit = safeValue(label) ? setAttr(m, 'aria-label', label) : null;
    if (!edit) return result(f, 'name', 'suggest', { at: where(m), mapping: m, advice: `Add \`aria-label="${label}"\` (${source}); the attribute is bound to an expression here, so change the value where it is computed.` });
    return result(f, 'name', mode, { at: where(m), edits: [edit], basis: source, change: `aria-label="${label}"` });
  };
  if (title && !title.bound && title.value?.trim()) return named(title.value.trim(), 'the element\'s own `title`, which sighted mouse users already see');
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
  for (const t of tokens) {
    const label = ICONS[t.token];
    if (label) return named(label, `the ${t.how} shown inside it`);
  }
  const href = attrOf(m.tag, 'href')?.value;
  const draft = tokens[0] ? humanize(tokens[0].token) : href && !/^(#|javascript:)/.test(href) ? humanize(href.split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? '') : '';
  return result(f, 'name', 'suggest', {
    at: where(m), mapping: m,
    ...(draft && safeValue(draft) && setAttr(m, 'aria-label', draft) ? { edits: [setAttr(m, 'aria-label', draft)], change: `aria-label="${draft}"` } : {}),
    advice: draft ? `Name it after what it does. Draft from ${tokens[0] ? tokens[0].how : `its link target \`${href}\``}: "${draft}" (check the wording).` : 'Add visible text or an `aria-label` that says what it does; nothing in the source says it reliably.',
  });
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
      const id = idAttr?.value || ctx.freshId(attrOf(m.tag, 'name')?.value || labelText);
      const lm = { ...m, tag: ltag };
      const edits = [setAttr(lm, 'for', id), ...(idAttr ? [] : [setAttr(m, 'id', id)])];
      return result(f, 'label', 'auto', { at: where(m), edits, basis: `the label "${labelText}" written just before the field`, change: `<label for="${id}"> ↔ id="${id}"` });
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
  const src = attrOf(m.tag, 'src');
  const file = src?.value ?? '';
  if (file && DECORATIVE_FILE.test(file.split('/').pop())) {
    const e = setAttr(m, 'alt', '');
    if (e) return result(f, 'alt', 'auto', { at: where(m), edits: [e], basis: `the file name \`${file.split('/').pop()}\` says it is layout (spacer/border/background…)`, change: 'alt=""  (decorative)' });
  }
  const draft = file ? humanize(file.split('/').pop()) : '';
  return result(f, 'alt', 'suggest', {
    at: where(m), mapping: m,
    advice: `Needs a person: write what the image conveys in this context, or \`alt=""\` if it is decorative.${draft ? ` (The file name only says "${draft}"; that is not alt text.)` : ''}`,
  });
}

export function isLarge(styles) {
  const px = parseFloat(styles['font-size']);
  const w = parseInt(styles['font-weight'], 10) || 400;
  return px >= 24 || (px >= 18.66 && w >= 700);
}

// Tokens of the same scale: same first name segment (--brand-*, --text-*),
// one colour each.
function siblingTokens(name, tokens) {
  const family = name.replace(/^--/, '').split('-')[0];
  const out = [];
  for (const [n, list] of tokens) {
    if (n === name || n.replace(/^--/, '').split('-')[0] !== family || list.length !== 1) continue;
    out.push({ name: n, original: list[0].original, L: luminance(list[0].color) });
  }
  return out;
}

function fixContrast(f, m, ctx) {
  if (f.kind !== 'fail') return result(f, 'contrast', 'suggest', { at: where(m), mapping: m, advice: 'Measured on pixels as needing review; adjust the colours if the text is not readable.' });
  const st = f.evidence?.styles ?? {};
  const fg = parseColor(st.color);
  const probe = ctx.probe(f);
  const bg = probe?.bg;
  if (!fg || fg.a < 1 || parseFloat(st.opacity ?? '1') < 1) return result(f, 'contrast', 'suggest', { at: where(m), mapping: m, advice: 'The text colour is translucent; pick an opaque colour with at least 4.5:1 against its background.' });
  if (!bg) return result(f, 'contrast', 'suggest', { at: where(m), mapping: m, advice: `The background could not be measured as one colour (${probe?.why ?? 'element not found again'}); pick a text colour with at least ${isLarge(st) ? 3 : 4.5}:1 against it.` });
  const target = isLarge(st) ? 3 : 4.5;
  // Where is the colour written? On the element itself first, then the style rules.
  const origins = [];
  if (m.status === 'mapped') {
    const ca = attrOf(m.tag, 'color');
    if (ca && !ca.bound && sameColor(parseColor(ca.value), fg)) origins.push({ file: m.file, rel: m.rel, start: ca.vStart, end: ca.vEnd, original: ca.value, how: `the \`color\` attribute at ${m.rel}:${m.line}` });
    const sa = attrOf(m.tag, 'style');
    if (!origins.length && sa && !sa.bound) {
      const d = /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(sa.value);
      const c = d && colorsIn(d[1]).find((x) => sameColor(x.color, fg));
      if (c) { const at = sa.vStart + d.index + d[0].indexOf(d[1]) + c.start; origins.push({ file: m.file, rel: m.rel, start: at, end: at + c.text.length, original: c.text, how: `the inline style at ${m.rel}:${m.line}` }); }
    }
  }
  if (!origins.length) {
    const el = ctx.element(f, m);
    const tokens = ctx.tokens();
    const direct = [], all = [];
    for (const sh of ctx.sheets) {
      for (const r of sh.rules) {
        for (const d of r.decls) {
          if (d.prop !== 'color') continue;
          const v = /var\(\s*(--[\w-]+)/.exec(d.value);
          let o = null;
          if (v) { const t = tokens.get(v[1]); if (t?.length === 1 && sameColor(t[0].color, fg)) o = t[0]; } else {
            const c = colorsIn(d.value).find((x) => sameColor(x.color, fg));
            if (c) o = { file: sh.file, rel: sh.rel, start: d.vStart + c.start, end: d.vStart + c.end, original: c.text, how: `\`${r.selector} { color }\` in ${sh.rel}:${lineOf(sh.text, d.start).line}` };
          }
          if (!o) continue;
          all.push(o);
          if (selectorTargets(r.selector, el)) direct.push(o);
        }
      }
    }
    const uniq = (xs) => [...new Map(xs.map((x) => [`${x.file}:${x.start}`, x])).values()];
    const pick = uniq(direct).length ? uniq(direct) : uniq(all);
    if (pick.length === 1) origins.push(pick[0]);
    else if (pick.length > 1) return result(f, 'contrast', 'suggest', { at: where(m), mapping: m, advice: `The colour ${toHex(fg)} is written in ${pick.length} places that could style this element (${pick.map((p) => p.how).join('; ')}); change the one that applies to a colour with at least ${target}:1.` });
  }
  const best = nearestPassing(fg, bg, target);
  if (!origins.length || !best) {
    return result(f, 'contrast', 'suggest', { at: where(m), mapping: m, advice: `${best ? `Use ${toHex(best.color)} (same hue, ${best.ratio.toFixed(2)}:1 on ${toHex(bg)})` : `No colour of this hue reaches ${target}:1 on ${toHex(bg)}`}; the source of the colour ${toHex(fg)} was not found${m.status === 'mapped' ? '' : ` (${mappingNote(m)})`}.` });
  }
  const o = origins[0];
  // A design token is one step of a scale (--brand, --brand-hover,
  // --brand-active; --text, --text-muted, --text-light). Moving it past or
  // onto a sibling changes the design system beyond this element, in states
  // the proof does not measure (hover now lighter than the base): a person
  // decides that.
  if (o.token) {
    const scale = siblingTokens(o.token, ctx.tokens());
    const L = luminance(best.color), L0 = luminance(o.color);
    const crossed = scale.filter((s) => Math.sign(L - s.L) !== Math.sign(L0 - s.L));
    if (crossed.length) {
      return result(f, 'contrast', 'suggest', { at: where(m), mapping: m, suggestedChange: `${o.original} → ${formatLike(o.original, best.color)}`, advice: `The colour comes from the token \`${o.token}\`; the nearest passing value ${toHex(best.color)} (${best.ratio.toFixed(2)}:1 on ${toHex(bg)}) would move it past or onto ${crossed.map((s) => `\`${s.name}\` (${s.original})`).join(', ')}, changing the order of its scale. Adjust the scale, or give this text its own colour.` });
    }
  }
  return result(f, 'contrast', 'auto', {
    at: where(m), edits: [{ file: o.file, rel: o.rel, start: o.start, end: o.end, text: formatLike(o.original, best.color), contrast: { fg, bg, target, original: o.original } }],
    basis: `${o.how}; ${ratio(fg, bg).toFixed(2)}:1 → ${best.ratio.toFixed(2)}:1 on ${toHex(bg)} (hue and saturation kept, lightness moved ${(best.delta * 100).toFixed(1)}%)`,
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

// The served <html> of a lang finding: the mapped one, else those whose
// written `lang` agrees with the rendered one.
function servedHtml(f, m, all) {
  const renderedLang = /^<html\b[^>]*\slang="([^"]*)"/.exec(f.evidence?.excerpt ?? '')?.[1] ?? null;
  return m.status === 'mapped' ? all.filter((h) => h.file === m.file && h.tag.start === m.tag.start)
    : all.filter((h) => { const a = attrOf(h.tag, 'lang'); return a?.bound || (a?.value ?? null) === renderedLang; });
}

function fixLang(f, m, ctx) {
  const all = ctx.htmlTags();
  const html = servedHtml(f, m, all);
  if (html.length !== 1) return result(f, 'lang', 'suggest', { advice: `Add \`lang\` to \`<html>\`. ${html.length ? `${html.length} <html> tags in the source (${html.map((h) => h.rel).join(', ')}); set it in the one that is served.` : 'No <html> tag in the source (the page shell may be generated by the framework config).'}` });
  const h = html[0];
  const cur = attrOf(h.tag, 'lang');
  if (f.rule === 'axe/html-lang-valid' && cur && !cur.bound) {
    const fixed = cur.value.replace(/_/g, '-').replace(/^([a-z]{2,3})(-[a-z]{2})?$/i, (_, a, b) => `${a.toLowerCase()}${b ? b.toUpperCase() : ''}`);
    if (fixed !== cur.value && /^[a-z]{2,3}(-[A-Z]{2})?$/.test(fixed)) return result(f, 'lang', 'auto', { at: { rel: h.rel, line: h.line }, edits: [setAttr(h, 'lang', fixed)], basis: `\`${cur.value}\` is the same tag written in a non-BCP 47 form`, change: `lang="${fixed}"` });
  }
  // One <html> (an SPA's index.html) serves every page it was found on: its
  // language is read from all their text, so one edit gets one decision
  // (not "en" from the home page and "too little text" from /login).
  const same = (ctx.findings ?? [f]).filter((g) => /html-has-lang|html-lang-valid/.test(g.rule) && servedHtml(g, ctx.locate(g), all).some((x) => x.file === h.file && x.tag.start === h.tag.start));
  const text = [...new Set((same.length ? same : [f]).map((g) => ctx.probe(g)?.text ?? ''))].join(' ').trim();
  const guess = text.length >= 200 ? franc(text, { minLength: 50 }) : 'und';
  const tag = ISO3[guess];
  if (!tag || cur?.bound) return result(f, 'lang', 'suggest', { at: { rel: h.rel, line: h.line }, advice: `Add \`lang\` with the page's language to \`<html>\` in ${h.rel}${tag ? '' : ' (too little text to tell the language reliably)'}.` });
  return result(f, 'lang', 'auto', { at: { rel: h.rel, line: h.line }, edits: [setAttr(h, 'lang', tag)], basis: `the page text (${text.length} characters) reads as ${guess} (franc)`, change: `<html lang="${tag}">` });
}

function fixStructure(f, m, ctx) {
  if (f.rule === 'axe/landmark-one-main') {
    const c = ctx.mainCandidates();
    if (c.length === 1) {
      const e = setAttr(c[0], 'role', 'main');
      if (e) return result(f, 'structure', 'auto', { at: { rel: c[0].rel, line: c[0].line }, edits: [e], basis: `the only container named main/content in the source (${c[0].rel}:${c[0].line}, ${c[0].why})`, change: 'role="main"' });
    }
    return result(f, 'structure', 'suggest', { advice: c.length ? `Several containers could be the main content (${c.map((x) => `${x.rel}:${x.line}`).join(', ')}); wrap the right one in \`<main>\`.` : 'Wrap the page\'s main content in `<main>`; no container in the source says which it is.' });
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
const NATIVE = /^(a|button|input|select|textarea|summary|details|area|iframe|audio|video)$/i;
// Interactive in its source: a native control, a role, or a click/key handler in any syntax.
const interactive = (tag) => NATIVE.test(tag.name) || tag.attrs.some((x) => /^(role|contenteditable)$/i.test(x.name) || /^(on[a-z]*(click|key|mouse|pointer|touch)|on:(click|key)|@(click|key)|v-on:(click|key)|\((click|key))/i.test(x.name));

// A positive tabindex pulls the element ahead of the page's own order. On a control, 0 keeps it
// focusable in DOM order (the attribute keeps its syntax: tabindex="3", tabIndex={3},
// :tabindex="3"); on an element that does nothing (no role, no handler) the tabindex goes, so it
// stops taking focus at all. A value that is not a literal number is a suggestion.
function fixOrder(f, m) {
  const advice = 'Use `tabindex="0"` (or none) and put the element where it belongs in the DOM; a positive tabindex jumps it ahead of everything else in the tab order.';
  if (m.status !== 'mapped') return result(f, 'order', 'suggest', { mapping: m, advice: `${advice} Source not located: ${mappingNote(m)}.` });
  const a = attrOf(m.tag, 'tabindex');
  const raw = a ? m.text.slice(a.start, a.end) : '';
  const lit = /^[:\w-]*tab[iI]ndex\s*=\s*(?:\{\s*)?["']?\s*(\d+)\s*["']?(?:\s*\})?$/.exec(raw);
  if (!lit || Number(lit[1]) <= 0) return result(f, 'order', 'suggest', { at: where(m), mapping: m, advice });
  if (!interactive(m.tag)) return result(f, 'order', 'auto', { at: where(m), edits: [dropAttr(m, a)], basis: `\`${raw}\` makes a <${m.tag.name}> with no role or handler a tab stop ahead of the page's own order; it does nothing when focused`, change: `remove ${raw}` });
  const text = raw.replace(/\d+(?=\s*["'}]*\s*$)/, '0');
  return result(f, 'order', 'auto', { at: where(m), edits: [{ file: m.file, rel: m.rel, start: a.start, end: a.end, text }], basis: `\`${raw}\` puts the element ahead of the page's own order; 0 keeps it focusable where it is in the DOM`, change: text });
}

// A native control taken out of the tab order (tabindex="-1") that keyboard users need. Not in
// a widget that moves focus itself (toolbar, tabs, menu, grid...: a roving tabindex), where -1 is
// how it works.
function fixReach(f, m, ctx) {
  const advice = 'Remove `tabindex="-1"` so keyboard users can reach the control (unless a composite widget moves focus to it with the arrow keys).';
  if (m.status !== 'mapped') return result(f, 'reach', 'suggest', { mapping: m, advice: `${advice} Source not located: ${mappingNote(m)}.` });
  const a = attrOf(m.tag, 'tabindex');
  const raw = a ? m.text.slice(a.start, a.end) : '';
  const roving = /role=["'{]*(toolbar|tablist|menu|menubar|grid|treegrid|listbox|radiogroup|tree)\b/.test(m.text.slice(Math.max(0, m.tag.start - 2000), m.tag.start));
  // A component (S.BuyButton, <Button>) counts by the element it rendered.
  const native = NATIVE.test(m.tag.name) || (/^[A-Z]|\./.test(m.tag.name) && NATIVE.test(f.tag ?? ''));
  if (!native || !/^[:\w-]*tab[iI]ndex\s*=\s*(?:\{\s*)?["']?\s*-1\s*["']?(?:\s*\})?$/.test(raw) || roving) return result(f, 'reach', 'suggest', { at: where(m), mapping: m, advice });
  return result(f, 'reach', 'auto', { at: where(m), edits: [dropAttr(m, a)], basis: `a <${m.tag.name}> is focusable by itself; \`${raw}\` took it out of the tab order, so keyboard users cannot use it`, change: `remove ${raw}` });
}

// The element's own visible text from the scanned markup (the excerpt is the whole element).
const visibleText = (excerpt = '') => excerpt.replace(/^<[^>]*>/, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

// An aria-label that does not contain the visible text replaces it as the name, so a voice user
// saying what they see misses. When the visible text is real words, it is the name: the
// aria-label goes. (Visible text that is only a number or a symbol keeps its label: a suggestion.)
function fixMismatch(f, m) {
  const visible = visibleText(f.evidence?.excerpt);
  const quote = visible.length > 60 ? `${visible.slice(0, 57)}...` : visible;
  if (m.status !== 'mapped') return result(f, 'mismatch', 'suggest', { mapping: m, advice: `Start the accessible name with the visible text ("${quote}"), or drop the \`aria-label\` so the visible text is the name. Source not located: ${mappingNote(m)}.` });
  // Used through a component (<AppLink name="login">): the aria-label is on its root element.
  const own = attrOf(m.tag, 'aria-label');
  const site = own ? m : m.component && attrOf(m.component.tag, 'aria-label') ? { ...m.component, status: 'mapped' } : m;
  const a = attrOf(site.tag, 'aria-label');
  if (!a || !/\p{L}{3,}/u.test(visible)) return result(f, 'mismatch', 'suggest', { at: where(m), mapping: m, advice: `Start the accessible name with the visible text${visible ? ` ("${quote}")` : ''}; speech-input users say what they see.` });
  const raw = site.text.slice(a.start, a.end);
  const at = { rel: site.rel, ...lineOf(site.text, site.tag.start) };
  return result(f, 'mismatch', 'auto', { at, edits: [dropAttr(site, a)], basis: `the element's visible text ("${quote}") names it; \`${raw}\` hid that name from speech-input users`, change: `remove ${raw}` });
}

const FIXERS = { reach: fixReach, mismatch: fixMismatch, order: fixOrder, autocomplete: fixAutocomplete, name: fixName, label: fixLabel, alt: fixAlt, contrast: fixContrast, target: fixTarget, focus: fixFocus, lang: fixLang, structure: fixStructure };

export function fixFinding(f, ctx) {
  const family = familyOf(f.rule);
  if (!family) return result(f, null, 'none', { advice: 'No fixer for this rule yet.' });
  const m = ctx.locate(f);
  return FIXERS[family](f, m, ctx);
}
