// Reading what Orca said. The vocabulary below is Orca 48's own (en): AT-SPI
// localized role names (Atspi.role_get_localized_name), and the role, state
// and context strings in orca/object_properties.py and orca/messages.py.
// It is used to separate what Orca adds (role, states, context) from what
// the page supplied (names, text).

export const readText = (speech = []) => speech.map((u) => u.text).join(' ').replace(/\s+/g, ' ').trim();

// Roles Orca speaks for controls (a subset of AT-SPI role names plus Orca's).
export const CONTROL_ROLES = [
  'push button menu', 'toggle button', 'button', 'visited link', 'link', 'check box', 'check menu item',
  'radio menu item', 'radio button', 'editable combo box', 'combo box', 'password text', 'entry', 'page tab list',
  'page tab', 'menu item', 'menu bar', 'menu', 'slider', 'spin button', 'list box', 'tree item', 'switch',
  'list item', 'table cell', 'column header', 'row header', 'scroll bar', 'horizontal slider', 'vertical slider',
];
const OTHER_ROLES = [
  'heading', 'dialog', 'alert', 'document web', 'frame', 'section', 'paragraph', 'list', 'table', 'image',
  'grouping', 'panel', 'form', 'landmark', 'navigation', 'region', 'search', 'banner', 'information',
  'main content', 'complementary content', 'article', 'figure', 'feed', 'tool bar', 'status bar', 'tree',
  'label', 'static', 'separator', 'progress bar', 'block quote', 'math', 'note', 'notification', 'log', 'timer',
];
export const STATES = [
  'partially checked', 'not checked', 'checked', 'not pressed', 'pressed', 'not selected', 'selected',
  'expanded', 'collapsed', 'on', 'off', 'required', 'invalid entry', 'invalid spelling', 'invalid grammar',
  'read only', 'grayed', 'visited', 'unvisited', 'clickable', 'multi-select', 'has long description',
  'sorted ascending', 'sorted descending', 'sorted', 'name missing',
];
// Context Orca speaks when the caret crosses container boundaries, and mode
// and wrap messages.
const CONTEXT = [
  // Chromium's own prompt for unlabeled images (its image-description feature).
  /\bto get missing image descriptions, open the context menu.?/gi, /\bunlabeled (image|graphic)\b/gi,
  /\bleaving [a-z ]+\./gi, /\blist with \d+ items?\b/gi, /\b\d+ of \d+\b/gi, /\bheading \d\b/gi,
  /\b(tree|nesting) level \d+\b/gi, /\bitem \d+\b/gi, /\b(focus|browse) mode\b/gi, /\bwrapping to (top|bottom)\b\.?/gi,
  /\bno more [a-z ]+\./gi, /\b[a-z ]+ - chromium frame\b/gi,
];

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const byLength = (a) => [...a].sort((x, y) => y.length - x.length);
const ROLE_RE = new RegExp(`\\b(${byLength([...CONTROL_ROLES, ...OTHER_ROLES]).map(esc).join('|')})\\b`, 'gi');
const STATE_RE = new RegExp(`\\b(${byLength(STATES).map(esc).join('|')})\\b`, 'gi');
const CONTROL_RE = new RegExp(`\\b(${byLength(CONTROL_ROLES).map(esc).join('|')})\\b`, 'gi');

export const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Words left after removing Orca's own vocabulary: what the page supplied. */
export function residual(text) {
  let t = ` ${text} `;
  for (const re of CONTEXT) t = t.replace(re, ' ');
  t = t.replace(STATE_RE, ' ').replace(ROLE_RE, ' ');
  return norm(t);
}

/** Control roles Orca spoke, longest match first ("toggle button" not "button"). */
export function spokenControlRoles(text) {
  let t = String(text);
  for (const re of CONTEXT) t = t.replace(re, ' ');
  return [...new Set([...t.matchAll(CONTROL_RE)].map((m) => m[1].toLowerCase()))];
}

export function spokenStates(text) {
  return [...new Set([...String(text).matchAll(STATE_RE)].map((m) => m[1].toLowerCase()))];
}

/** True if `name` (normalised) appears in the utterance. */
export const says = (text, name) => !!norm(name) && ` ${norm(text)} `.includes(` ${norm(name)} `);
