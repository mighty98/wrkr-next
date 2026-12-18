// Judgement questions the decision layer answers. Each is a yes/no question
// whose "yes" means the target meets the requirement; decide() returns the
// probability of "no" (the target fails) alongside the answer.
//
// The model sees one short text built from DOM facts (renderInput below); the
// same renderer is used for the gold set, training and production, so what the
// model is evaluated on is exactly what it will be asked.
//
// `act` lists the W3C ACT rules whose labelled test cases supply gold answers.
// `vision` marks questions whose answer can depend on what an image shows: the
// text input (alt, file name, surrounding text) is a stand-in until an open
// vision model is wired in, and results on them say so.
export const QUESTIONS = {
  'page-title-descriptive': {
    sc: ['2.4.2'], act: ['c4a8a4'], vision: false,
    instructions: 'Does the page title describe the topic or purpose of this page, given its content?',
    criteria: { false: 'the title is about something else or says nothing specific about this page', true: 'the title describes this page' },
  },
  'heading-descriptive': {
    sc: ['2.4.6'], act: ['b49b2e'], vision: false,
    instructions: 'Does the heading describe the topic or purpose of the section it introduces?',
    criteria: { false: 'the heading does not describe its section', true: 'the heading describes its section' },
  },
  'link-descriptive': {
    sc: ['2.4.9'], act: ['aizyf1'], vision: false,
    instructions: 'Does the link text alone, without the surrounding text, say what the link does or where it goes?',
    criteria: { false: 'the link text alone does not say where it goes', true: 'the link text alone says where it goes' },
  },
  'link-in-context-descriptive': {
    sc: ['2.4.4'], act: ['5effbb'], vision: false,
    instructions: 'Can the purpose of the link be determined from its text together with its programmatic context (sentence, paragraph, list item, table cell and headers, description)?',
    criteria: { false: 'its purpose cannot be told from the link and its context', true: 'its purpose can be told from the link and its context' },
  },
  'field-label-descriptive': {
    sc: ['2.4.6'], act: ['cc0f0a'], vision: false,
    instructions: 'Does the label of this form field describe what the user should enter or choose?',
    criteria: { false: 'the label does not describe what to enter', true: 'the label describes what to enter' },
  },
  'image-name-descriptive': {
    sc: ['1.1.1'], act: ['qt1vmo'], vision: true,
    instructions: 'Does the text alternative describe what the image shows or what it is for?',
    criteria: { false: 'the text alternative does not describe the image', true: 'the text alternative describes the image' },
  },
  'image-decorative': {
    sc: ['1.1.1'], act: ['e88epe'], vision: true,
    instructions: 'This image is hidden from assistive technology. Is it purely decorative, conveying no information that is not already in the text?',
    criteria: { false: 'the image conveys information', true: 'the image is purely decorative' },
  },
  'visual-reference-has-alternative': {
    sc: ['1.3.3'], act: ['9bd38c'], vision: false,
    instructions: 'If this text identifies content by its position, shape, size, colour or other visual characteristic, is the same content also identified in a non-visual way (its name, a heading, a label)? Answer yes if it does not rely on visual characteristics.',
    criteria: { false: 'it relies on visual characteristics alone', true: 'it does not rely on visual characteristics alone' },
  },
  'text-in-declared-language': {
    sc: ['3.1.1', '3.1.2'], act: ['ucwvc8', 'off6ek'], vision: false,
    instructions: 'Is this text written in the declared language?',
    criteria: { false: 'the text is in another language', true: 'the text is in the declared language' },
  },
};

// Question types reported by an existing check, with the check's rule: the
// integration note in engine/decide/RESULTS.md maps each review finding here.
export const FROM_CHECK = {
  'wrkr/page-title-not-descriptive': 'page-title-descriptive',
  'wrkr/link-purpose-unclear': 'link-in-context-descriptive',
  'wrkr/alt-is-filename': 'image-name-descriptive',
  'wrkr/alt-is-generic': 'image-name-descriptive',
  'wrkr/decorative-image-with-title': 'image-decorative',
  'wrkr/instructions-rely-on-senses': 'visual-reference-has-alternative',
  'wrkr/language-of-part': 'text-in-declared-language',
  'wrkr/page-language-mismatch': 'text-in-declared-language',
};

const LINE = (k, v) => (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) ? null : `${k}: ${Array.isArray(v) ? v.join(' | ') : v}`);

// Fields in order of importance: the model truncates from the end when the
// input is longer than its context, so the target comes first and bulk text last.
const ORDER = {
  'page-title-descriptive': ['title', 'headings', 'text'],
  'heading-descriptive': ['heading', 'level', 'hidden', 'section'],
  'link-descriptive': ['link', 'role', 'destination', 'destinationText'],
  'link-in-context-descriptive': ['link', 'role', 'description', 'context', 'listParent', 'tableHeaders', 'heading', 'destination', 'destinationText'],
  'field-label-descriptive': ['label', 'name', 'field', 'autocomplete', 'group', 'heading', 'nearby'],
  'image-name-descriptive': ['name', 'element', 'file', 'inLink', 'context'],
  'image-decorative': ['element', 'altAttribute', 'hiddenBy', 'file', 'context'],
  'visual-reference-has-alternative': ['text', 'hidden', 'headings', 'landmarks', 'controls', 'frames'],
  'text-in-declared-language': ['declared', 'text'],
};

export function renderInput(type, fields) {
  const order = ORDER[type];
  if (!order) throw new Error(`unknown question type ${type}`);
  return order.map((k) => LINE(k, fields[k])).filter(Boolean).join('\n');
}
