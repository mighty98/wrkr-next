// Prompts and answer schemas. The system prompt is the stable prefix: the
// rules, every recipe and the repo's conventions, byte-identical for every
// task of a run (and across runs of the same repo), cached by the provider.
// Everything that varies is in the user message after it.
import { recipesText } from './recipes.js';
import { conventionsText } from './conventions.js';

export const MODELS = { triage: 'claude-haiku-5-5', change: 'claude-sonnet-5-5', escalate: 'claude-opus-5-5' };

export function systemPrompt(conv) {
  return `You fix accessibility failures in a web app's source code, one finding at a time. A program applies your edit, rebuilds the app, replays the page where the finding appeared and re-runs the same checks: the fix is kept only if the finding is gone, no new finding appears, the repo's tests still pass and nothing else changes on screen. Nobody reviews your reasoning; only the measured result counts.

Rules:
1. Smallest change that fixes the finding: usually one attribute or one CSS declaration. Never reformat, rename, reorder or tidy anything else.
2. Change only the lines you planned, in the files and line windows you were shown. A name the file does not have yet has to be given to it in the same edit, the way the rest of the project has it: the lines for that are in the plan.
3. No content or wording changes beyond what accessibility needs. Do not add visible text, and do not change existing text, links, classes or behaviour unless the recipe requires it.
4. New text for assistive technology (aria-label, alt, label text) uses the repo's i18n function when it has one, following its examples. Where no key says it yet, add one in every language you were shown the texts of, each in its language, and change no text that is there.
5. Never invent alt text. Write it only from the attached image, in the context of the page. If you were not shown the image, or cannot tell what it means there, answer needs-human (or give altConfidence "low").
6. Words come from the app: name controls after what they do, in the page's language, as short as the repo's existing labels.
7. needs-human is for three cases, and the reason says which: the words are the authors' (the text of a heading); nothing shown says what a thing means or does; the place to change is not shown. That an edit reaches more than this element is not one of them: what else it changes is measured and shown to the people who decide. A shared rule whose colour cannot be read here cannot be read in its other uses on this background either: change it there. When only this element needs it, give the element its own: a class it can have, or a rule of its own after the shared one.
8. Edits replace whole lines: give the full new text of the lines from startLine to endLine, with their original indentation. Keep the file valid (JSX, Vue, Svelte, Angular, HTML, CSS).

Fix recipes, by rule:
${recipesText()}

This repository:
${conventionsText(conv)}`;
}

const site = { type: 'object', additionalProperties: false, required: ['file', 'startLine', 'endLine', 'change'], properties: { file: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' }, change: { type: 'string', description: 'what changes on these lines, in a few words' } } };

export const TRIAGE_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['difficulty', 'reason', 'sites', 'needs', 'risk'],
  properties: {
    difficulty: { type: 'string', enum: ['easy', 'hard', 'needs-human'] },
    reason: { type: 'string' },
    sites: { type: 'array', items: site, description: 'every range of lines that will change, each as short as it can be' },
    needs: { type: 'array', items: { type: 'string' }, description: 'every function, component or value the change will use that this file does not have yet, by its name; empty when there is none' },
    risk: { type: 'string', enum: ['low', 'medium', 'high'] },
  },
};

export const CHANGE_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['outcome', 'edits', 'altConfidence', 'explanation'],
  properties: {
    outcome: { type: 'string', enum: ['fixed', 'needs-human'] },
    edits: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['file', 'startLine', 'endLine', 'replacement'], properties: { file: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' }, replacement: { type: 'string', description: 'the complete new text of lines startLine..endLine' } } } },
    altConfidence: { type: 'string', enum: ['high', 'low', 'n/a'], description: 'for alt text drafted from the image: high only if the image plainly shows what the text says' },
    explanation: { type: 'string', description: 'one sentence: what changed and why it fixes the finding' },
  },
};

export function triageUser(pack) {
  return `${pack.text}

Classify and plan. easy: a one-place change you can make confidently from what is shown. hard: fixable from what is shown but needs care (several lines, a component prop, CSS). needs-human: see rules 5 and 7, or the source shown is not where the fix belongs. For easy and hard, list the exact line ranges that will change, and under "needs" every name the change will use that the file does not have yet: where it comes from in this project is looked up and shown for the edit.`;
}

export function changeUser(pack, plan, failure) {
  return `${pack.text}

Plan (${plan.difficulty}, risk ${plan.risk}): ${plan.reason}
${plan.sites.map((s) => `- ${s.file} lines ${s.startLine}-${s.endLine}: ${s.change}`).join('\n')}
${failure ? `\nYour previous edit did not hold up when measured:\n${failure.edit}\nResult: ${failure.why}\nWrite a different edit that fixes the finding without that problem, or answer needs-human.\n` : ''}
Write the edit. Only the planned line ranges; each replacement is the full new text of its lines.`;
}
