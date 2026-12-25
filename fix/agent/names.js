// Names for controls that have none, from what the controls were seen to do (fix/press.js), and the test each name has to
// pass: a reader who gets the name and nothing else of the control finds, among everything the controls of that page do,
// what this one does. The pick is compared with what was seen, so a wrong name fails, and nobody's taste decides.
import { createHash } from 'node:crypto';

const text = { type: 'string' }, object = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties }), list = (items) => ({ type: 'array', items });

export const NAME_SCHEMA = object({ names: list(object({ control: { type: 'integer' }, name: { ...text, description: 'the name, or "" when what is shown does not say what the control does' }, why: { ...text, description: 'one short sentence: what it rests on' } })) });
export const PICK_SCHEMA = object({ picks: list(object({ name: { type: 'integer', description: 'the number of the name' }, does: { ...text, description: 'the letter of what somebody would expect it to do, or "none"' } })) });

const NAME = `You name controls of a web app for people who cannot see them: a screen reader says the name and nothing else. Each control was pressed in a copy of the app, and what happened is written down; that is what the name has to say. The picture and the source help to choose the words, what happened decides.

- Name what it does for the person, in as few words as the app's other names use ("Remove item", "One less", "Open menu"), in the language of the page.
- Never name the icon ("Minus", "Three dots").
- Where several controls of the page do nearly the same, the name says what tells this one apart, when that is known from what is shown and is the same for every place the source is used.
- When what happened and the source do not say what the control does, answer "" for its name. A wrong name is worse than none.`;

const PICK = `You test names of controls. Somebody who cannot see a web page hears only the name of a control and presses it. You get names, and a list of things that controls of that page do. For each name say which of these things the person would expect to happen.

- Judge each name by itself. Two names may mean the same thing, a name may mean none of them, and most things on the list belong to no name here.
- Only what the name says counts. When it would fit two things of the list equally well, or none, answer "none".`;

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export const letter = (i) => (i < 26 ? LETTERS[i] : `${LETTERS[Math.floor(i / 26) - 1]}${LETTERS[i % 26]}`);
/** An order nobody chose, the same on every run. */
export const lot = (l, seed, by) => [...l].map((x) => [createHash('sha256').update(`${seed}\u0000${by(x)}`).digest('hex'), x]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, x]) => x);
const told = (effect) => effect.join('; ');

/** controls: [{ effect: [text], elsewhere: [{ page, effect }] where the same line did something else, source, tag, picture }], names the page's other controls have, the page's title and language. */
export function nameRequest({ page, controls, others = [], failed = null }) {
  return {
    system: NAME, schema: NAME_SCHEMA, maxTokens: 3000, effort: 'medium',
    images: controls.flatMap((c) => (c.picture ? [c.picture] : [])),
    user: [`Page "${page.title}"${page.lang ? `, language ${page.lang}` : ''}, address ${page.route}.`,
      others.length ? `Names of other controls on it: ${others.slice(0, 30).map((n) => `"${n}"`).join(', ')}.` : '',
      ...controls.map((c, i) => `\nControl ${i + 1}: <${c.tag}>${c.picture ? ` (attached picture ${controls.slice(0, i + 1).filter((x) => x.picture).length})` : ''}\nPressed twice in a copy of the app, both times it ${told(c.effect)}.${(c.elsewhere ?? []).map((x) => `\nThe same line also draws it on ${x.page}; there it ${told(x.effect) || 'did nothing that was seen'}.`).join('')}\nWritten at line ${c.line}, marked with ">"; what stands around it are other parts of the page:\n${c.source}${failed?.[i] ? `\nThe name "${failed[i].name}" was tried: a reader who heard only that expected ${failed[i].instead ? `this instead: ${failed[i].instead}` : 'none of the things controls of this page do'}.` : ''}`),
      '\nGive every control its name.'].filter(Boolean).join('\n'),
  };
}

/**
 * The test: { request, right(answer) -> [{ ok, instead }] } for names, each with what its control was seen to do; `all` is
 * what every control of the page does. Things that read the same are one thing.
 */
export function pickRequest({ page, names, all, seed = '' }) {
  const things = lot([...new Set([...all, ...names.map((n) => n.effect)].map(told))].filter(Boolean), `${page.route}${seed}`, (x) => x);
  return {
    things,
    request: { system: PICK, schema: PICK_SCHEMA, maxTokens: 1500, effort: 'medium', images: [],
      user: `Page "${page.title}".\n\nWhat controls of this page do:\n${things.map((t, i) => `${letter(i)}. ${t}`).join('\n')}\n\nNames:\n${names.map((n, i) => `${i + 1}. "${n.name}"`).join('\n')}\n\nFor every name, the letter of the thing it says, or "none".` },
    /** Taken for something its control does not do: that is known, whoever is right about the words. ("none" is an answer, and no contradiction.) */
    wrong(answer) {
      const no = this.right(answer).flatMap((x, i) => (x.instead ? [`what you chose for ${i + 1}, "${names[i].name}", is not what that control does: it does not do this: ${x.instead}`] : []));
      return no.length && things.length > 2 ? no.join('; ') : null; // (of two things the other one would be left, and that is no test)
    },
    right(answer) {
      return names.map((n, i) => {
        const said = String(answer?.picks?.find((p) => p.name === i + 1)?.does ?? 'none').trim().replace(/\..*$/, ''), k = things.findIndex((_, j) => letter(j) === said.toUpperCase());
        // (One thing to pick from is no test: whatever the name, it is that one.)
        return { ok: things.length > 1 && k >= 0 && things[k] === told(n.effect), instead: k >= 0 && things[k] !== told(n.effect) ? things[k] : null, of: things.length };
      });
    },
  };
}
