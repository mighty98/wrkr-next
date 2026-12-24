// Cross-checks: what the screen reader said, against what the page's DOM and
// Chromium's accessibility tree say it should be. Every finding carries the
// transcript evidence (command, exact utterance, element) and the spec text
// it rests on. No finding is raised from the DOM alone: each one needs the
// screen reader to have said (or not said) something specific.
import { residual, spokenControlRoles, spokenStates, says, norm } from './speech.js';

const SPEC = {
  name: { sc: ['4.1.2'], ref: 'WCAG 2.2 SC 4.1.2 Name, Role, Value ("the name and role can be programmatically determined"); Accessible Name and Description Computation 1.2' },
  role: { sc: ['4.1.2'], ref: 'WCAG 2.2 SC 4.1.2 Name, Role, Value; WAI-ARIA 1.2 §5 roles; HTML-AAM element mappings' },
  state: { sc: ['4.1.2'], ref: 'WCAG 2.2 SC 4.1.2 ("states ... can be programmatically set; and notification of changes to these items is available to user agents, including assistive technologies")' },
  dialog: { sc: ['4.1.2', '2.4.3'], ref: 'WAI-ARIA 1.2 dialog role ("authors SHOULD ensure that all dialogs ... have focus moved to them when opened"); WCAG 2.2 SC 2.4.3 Focus Order, SC 4.1.2' },
  heading: { sc: ['1.3.1', '2.4.6'], ref: 'WCAG 2.2 SC 1.3.1 Info and Relationships; SC 2.4.6 Headings and Labels; WAI-ARIA 1.2 heading role (name required)' },
  landmark: { sc: ['1.3.1'], ref: 'WCAG 2.2 SC 1.3.1 Info and Relationships; WAI-ARIA 1.2 landmark roles' },
};

// ARIA 1.2 role -> what Orca 48 speaks for it (AT-SPI role names via
// Chromium's ATK/AT-SPI mapping in core-aam / html-aam).
export const EXPECTED_SPEECH = {
  button: ['button', 'toggle button', 'push button menu'],
  togglebutton: ['toggle button', 'button'],
  link: ['link', 'visited link'],
  checkbox: ['check box'],
  radio: ['radio button'],
  switch: ['switch', 'toggle button'],
  textbox: ['entry', 'password text'],
  searchbox: ['entry'],
  combobox: ['combo box', 'editable combo box'],
  tab: ['page tab'],
  menuitem: ['menu item'],
  menuitemcheckbox: ['check menu item'],
  menuitemradio: ['radio menu item'],
  slider: ['slider', 'horizontal slider', 'vertical slider'],
  spinbutton: ['spin button'],
  option: ['list item'],
  treeitem: ['tree item'],
  listbox: ['list box'],
  // <summary>: Chromium's role is DisclosureTriangle (HTML-AAM), spoken as a toggle button.
  disclosuretriangle: ['toggle button', 'button'],
  // DPUB-ARIA roles that are links (dpub-aam maps them to link).
  'doc-backlink': ['link', 'visited link'],
  'doc-biblioref': ['link', 'visited link'],
  'doc-glossref': ['link', 'visited link'],
  'doc-noteref': ['link', 'visited link'],
};

// ARIA 1.2 role tokens (for picking the authored role out of role="...").
const ARIA_ROLES = new Set(('alert alertdialog application article banner blockquote button caption cell checkbox code columnheader ' +
  'combobox complementary contentinfo definition deletion dialog directory document emphasis feed figure form generic grid ' +
  'gridcell group heading img insertion link list listbox listitem log main marquee math menu menubar menuitem ' +
  'menuitemcheckbox menuitemradio meter navigation none note option paragraph presentation progressbar radio radiogroup ' +
  'region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong subscript superscript ' +
  'switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem').split(' '));

/** DOM/ARIA role: first valid token of role="", else Chromium's (HTML-AAM implicit) role. */
export function authoredRole(n) {
  const explicit = (n.roleAttr ?? '').trim().toLowerCase().split(/\s+/).find((t) => ARIA_ROLES.has(t));
  // Presentational roles on focusable elements are ignored (ARIA 1.2 §9.2 conflict resolution).
  if (explicit && !(['none', 'presentation'].includes(explicit) && n.focusable)) return explicit;
  const r = n.role;
  if (r === 'button' && n.pressed !== undefined) return 'togglebutton';
  if (r === 'textField') return 'textbox';
  if (r === 'searchBox') return 'searchbox';
  if (r === 'comboBoxSelect' || r === 'comboBoxMenuButton') return 'combobox';
  if (r === 'MenuListOption' || r === 'listBoxOption') return 'option';
  if (r === 'toggleButton') return 'togglebutton';
  if (r === 'DisclosureTriangle') return 'disclosuretriangle';
  return r;
}

// Element the step landed on: the fact whose element is, or contains, the
// caret (structural navigation) or the focused element (Tab).
function factFor(facts, where, prefer = 'focus') {
  const path = (prefer === 'focus' ? where?.focus?.path ?? where?.caret?.path : where?.caret?.path ?? where?.focus?.path);
  if (!path) return null;
  let best = null;
  for (const f of facts) {
    if (f.path === path || path.startsWith(f.path + ' > ')) {
      if (!best || f.path.length > best.path.length) best = f;
    }
  }
  return best;
}

const ev = (step, pass, extra = {}) => ({
  pass, command: step.command, utterance: step.text, speech: step.speech?.map((u) => u.text), ...extra,
});

// Issues one activation probe shows (state change or dialog not announced).
const STATE_WORDS = {
  'aria-expanded': { true: ['expanded'], false: ['collapsed'] },
  'aria-checked': { true: ['checked', 'on'], false: ['not checked', 'off'], mixed: ['partially checked'] },
  'aria-pressed': { true: ['pressed'], false: ['not pressed'], mixed: ['partially checked', 'pressed'] },
  'aria-selected': { true: ['selected'], false: ['not selected'] },
};
export function probeIssues(p) {
  const issues = [];
  const add = (f) => issues.push(f);
  if (!p?.before) return issues;
  const said = spokenStates(p.text);
  const lost = p.after && !p.after.connected;
  const after = p.after;
  const changed = after ? Object.keys(STATE_WORDS).filter((a) => after.attrs[a] !== p.before.attrs[a]) : [];
  const nativeChanged = after && p.before.checked !== null && after.checked !== p.before.checked;
  for (const a of changed) {
    const want = STATE_WORDS[a][after.attrs[a]] ?? [];
    if (!want.some((w) => said.includes(w))) {
      add({ type: 'stateNotAnnounced', kind: 'fail', element: p.node.path, role: authoredRole(p.node), ...SPEC.state,
        message: `Activating with ${p.key} changed ${a} from ${p.before.attrs[a]} to ${after.attrs[a]}, but Orca said "${p.text}"`,
        evidence: { pass: 'probe', command: p.key, utterance: p.text, speech: p.speech.map((u) => u.text), before: p.before.attrs, after: after.attrs } });
    }
  }
  if (lost && !changed.length) {
    // The control was replaced (re-rendered): focus and its state are gone.
    if (!said.length) add({ type: 'stateNotAnnounced', kind: 'fail', element: p.node.path, role: authoredRole(p.node), ...SPEC.state,
      message: `Activating with ${p.key} replaced the control in the DOM; Orca announced no state: "${p.text}"`,
      evidence: { pass: 'probe', command: p.key, utterance: p.text, speech: p.speech.map((u) => u.text), replaced: true } });
  }
  if (nativeChanged && !said.length) {
    add({ type: 'stateNotAnnounced', kind: 'fail', element: p.node.path, role: authoredRole(p.node), ...SPEC.state,
      message: `Activating with ${p.key} changed checked to ${after.checked}, but Orca said "${p.text}"`,
      evidence: { pass: 'probe', command: p.key, utterance: p.text, speech: p.speech.map((u) => u.text) } });
  }
  // Rendering changed (class, controlled or adjacent content shown/hidden)
  // with no ARIA/native state to carry it, and Orca said nothing of it.
  if (after && !changed.length && !nativeChanged && !lost && after.url === p.before.url &&
      after.dialogs.length === p.before.dialogs.length && !said.length) {
    const visual = after.attrs.class !== p.before.attrs.class ||
      JSON.stringify(after.controlled) !== JSON.stringify(p.before.controlled) ||
      after.nextShown !== p.before.nextShown || after.nextText !== p.before.nextText;
    if (visual) add({ type: 'stateNotExposed', kind: 'review', element: p.node.path, role: authoredRole(p.node), ...SPEC.state,
      message: `Activating with ${p.key} changed what is shown (${[after.attrs.class !== p.before.attrs.class && 'class', after.nextShown !== p.before.nextShown && 'adjacent content', JSON.stringify(after.controlled) !== JSON.stringify(p.before.controlled) && 'controlled content'].filter(Boolean).join(', ')}) but exposes no state, and Orca said "${p.text}"`,
      evidence: { pass: 'probe', command: p.key, utterance: p.text, speech: p.speech.map((u) => u.text), before: p.before, after } });
  }
  if (after && after.dialogs.length > p.before.dialogs.length) {
    const opened = after.dialogs.filter((d) => !p.before.dialogs.some((b) => b.name === d.name && b.role === d.role));
    for (const d of opened) {
      const announced = /\bdialog\b/i.test(p.text) || (d.name && says(p.text, d.name));
      if (!announced) add({ type: 'dialogNotAnnounced', kind: 'fail', element: p.node.path, role: authoredRole(p.node), ...SPEC.dialog,
        message: `Activating with ${p.key} opened a ${d.role}${d.name ? ` "${d.name}"` : ''} (focus ${d.contains ? 'inside' : 'outside'} it), but Orca said "${p.text}"`,
        evidence: { pass: 'probe', command: p.key, utterance: p.text, speech: p.speech.map((u) => u.text), dialog: d } });
    }
  }
  return issues;
}

/**
 * @param transcript  passes.transcribe() output
 * @param facts       sr.facts() nodes (Chromium tree tied to DOM paths)
 * @param probes      probes.probe() results, each with an optional `retry`
 */
export function crossCheck(transcript, facts, probes = []) {
  const out = [];
  const add = (f) => {
    const key = `${f.type}|${f.element}`;
    if (!out.some((o) => `${o.type}|${o.element}` === key)) out.push(f);
  };

  // 1. Controls announced with no name, or with a name other than the tree's.
  // Orca's speech can trail a step by one (see RESULTS.md): a name counts as
  // announced if it is in the step, speech that arrived after it, or the next
  // step; "no name" needs the tree to agree that the name is empty.
  const around = (steps, i) => [steps[i - 1]?.text ?? '', steps[i].text, ...(steps[i].late ?? []).map((u) => u.text), steps[i + 1]?.text ?? ''].join(' ');
  for (const pass of ['tab', 'links', 'forms', 'buttons']) {
    const steps = transcript.passes[pass]?.steps ?? [];
    for (const [i, step] of steps.entries()) {
      if (step.end || !step.text) continue;
      // Orca's caret in a text field is not visible in the DOM selection (it
      // stays on the container), so a control under the caret falls back to
      // the focused element.
      let n = factFor(facts, step.where, pass === 'tab' ? 'focus' : 'caret');
      if ((!n || !EXPECTED_SPEECH[authoredRole(n)]) && pass !== 'tab' && step.where?.focus?.path) n = factFor(facts, { focus: step.where.focus }, 'focus');
      if (!n || !EXPECTED_SPEECH[authoredRole(n)]) continue;
      const left = residual(step.text);
      const treeName = norm(n.name);
      if (!treeName) {
        // The accessible name is empty. Orca then either says only the role,
        // or fills in a guess of its own (a link's URL file name, Chromium's
        // "To get missing image descriptions..." prompt, a select's value):
        // what the user hears either way is in the evidence.
        add({ type: 'noName', kind: 'fail', element: n.path, role: authoredRole(n), ...SPEC.name,
          message: left
            ? `${authoredRole(n)} has no accessible name; Orca filled in "${step.text}" from elsewhere (not a name the page gave it)`
            : `${authoredRole(n)} announced with no name: Orca said "${step.text}"`,
          evidence: ev(step, pass, { treeName: n.name, srFallback: left || null }) });
      } else if (!left && treeName && !says(around(steps, i), n.name)) {
        add({ type: 'nameNotAnnounced', kind: 'review', element: n.path, role: authoredRole(n), ...SPEC.name,
          message: `Chromium names this ${authoredRole(n)} "${n.name}" but Orca announced only "${step.text}"`,
          evidence: ev(step, pass, { treeName: n.name }) });
      }
    }
  }

  // 2. Role: Tab stops whose spoken role differs from the DOM/ARIA role, and
  // focusable elements with click/key handlers announced with no role.
  const tabSteps = transcript.passes.tab?.steps ?? [];
  for (const [i, step] of tabSteps.entries()) {
    if (step.end || !step.text) continue;
    const n = factFor(facts, step.where, 'focus');
    if (!n || n.path !== step.where?.focus?.path) continue;
    const role = authoredRole(n);
    const spoken = spokenControlRoles(step.text);
    const expected = EXPECTED_SPEECH[role];
    if (expected) {
      if (spoken.length && !spoken.some((s) => expected.includes(s)) &&
          !spokenControlRoles(around(tabSteps, i)).some((s) => expected.includes(s))) {
        add({ type: 'wrongRole', kind: 'fail', element: n.path, role, ...SPEC.role,
          message: `DOM/ARIA role is ${role} but Orca announced "${spoken.join(', ')}"`,
          evidence: ev(step, 'tab', { authoredRole: role, roleAttr: n.roleAttr, spokenRoles: spoken }) });
      }
    } else if (['generic', 'none', 'presentation', 'StaticText', 'paragraph', 'image', 'group', 'listitem'].includes(role) &&
               n.handlers?.length && !spoken.length) {
      add({ type: 'noRole', kind: 'fail', element: n.path, role, ...SPEC.role,
        message: `Focusable element with ${n.handlers.join('/')} handler announced with no role: Orca said "${step.text}"`,
        evidence: ev(step, 'tab', { authoredRole: role, handlers: n.handlers }) });
    }
  }

  // 3. State changes and dialogs after activation. A probe that shows an
  // issue is repeated on a freshly loaded page; the finding stands only if the
  // repeat shows it too (Orca's timing varies, and one silent attempt can be
  // a late announcement rather than a missing one).
  for (const p of probes) {
    let issues = probeIssues(p);
    if (p.retry) {
      const again = new Set(probeIssues(p.retry).map((i) => i.type));
      issues = issues.filter((i) => again.has(i.type))
        .map((i) => ({ ...i, evidence: { ...i.evidence, repeatUtterance: p.retry.text } }));
    }
    issues.forEach(add);
  }

  // 4. Headings and landmarks: tree vs what Orca's H / M passes reached.
  const heard = (pass) => (transcript.passes[pass]?.steps ?? []).filter((s) => !s.end);
  const headingsTree = facts.filter((f) => f.role === 'heading');
  const hSteps = heard('headings');
  if (transcript.passes.headings && transcript.passes.headings.end !== 'cap') {
    for (const h of headingsTree) {
      const hit = hSteps.some((s) => factFor([h], s.where, 'caret')) ||
        // Orca says "<name> [image] heading <level>"; the DOM caret cannot sit in
        // an image, so a heading made of an image is matched by its speech.
        (transcript.passes.headings.steps ?? []).some((s) => h.name && says(s.text, h.name) && new RegExp(`\\bheading ${h.level ?? '\\d'}\\b`, 'i').test(s.text));
      if (!hit && !norm(h.name)) add({ type: 'noName', kind: 'fail', element: h.path, role: 'heading', ...SPEC.heading,
        message: `Heading (level ${h.level}) has no accessible name, and Orca's heading pass (H) skips it`,
        evidence: { pass: 'headings', utterances: hSteps.map((s) => s.text) } });
      else if (!hit) add({ type: 'headingMissed', kind: 'fail', element: h.path, role: 'heading', ...SPEC.heading,
        message: `Heading "${h.name}" (level ${h.level}) is in the accessibility tree but Orca's heading pass (H) never reached it`,
        evidence: { pass: 'headings', utterances: hSteps.map((s) => s.text) } });
      else if (!norm(h.name)) {
        const s = hSteps.find((x) => factFor([h], x.where, 'caret'));
        if (s) add({ type: 'noName', kind: 'fail', element: h.path, role: 'heading', ...SPEC.heading,
          message: `Heading with no accessible name reached by H: Orca said "${s.text}"`, evidence: ev(s, 'headings') });
      }
    }
    for (const s of hSteps) {
      if (s.end) continue;
      if (s.where?.caret?.path && !factFor(headingsTree, s.where, 'caret') && /\bheading \d\b/i.test(s.text)) add({ type: 'headingExtra', kind: 'review',
        element: s.where?.caret?.path, role: 'heading', ...SPEC.heading,
        message: `Orca announced a heading ("${s.text}") at an element that is not a heading in Chromium's tree`,
        evidence: ev(s, 'headings') });
    }
  }
  // What Orca 48 says entering each landmark (object_properties.py).
  const LANDMARK_SPEECH = { banner: 'banner', navigation: 'navigation', main: 'main content', complementary: 'complementary content',
    contentinfo: 'information', region: 'region', search: 'search', form: 'form' };
  const LANDMARKS = new Set(['banner', 'navigation', 'main', 'complementary', 'contentinfo', 'region', 'search', 'form']);
  const landmarksTree = facts.filter((f) => LANDMARKS.has(f.role) && (!['region', 'form'].includes(f.role) || norm(f.name)));
  const mSteps = heard('landmarks');
  if (transcript.passes.landmarks && transcript.passes.landmarks.end !== 'cap') {
    for (const l of landmarksTree) {
      const phrase = LANDMARK_SPEECH[l.role];
      const hit = mSteps.some((s) => factFor([l], s.where, 'caret')) ||
        (transcript.passes.landmarks.steps ?? []).some((s) => says(s.text, phrase) && (!norm(l.name) || says(s.text, `${phrase} ${l.name}`)));
      if (!hit) add({ type: 'landmarkMissed', kind: 'fail', element: l.path, role: l.role, ...SPEC.landmark,
        message: `${l.role} landmark${l.name ? ` "${l.name}"` : ''} is in the accessibility tree but Orca's landmark pass (M) never reached it`,
        evidence: { pass: 'landmarks', utterances: mSteps.map((s) => s.text) } });
    }
  }
  return out;
}
