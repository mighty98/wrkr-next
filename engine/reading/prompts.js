// What the readers of a change are asked, and the shape of their answers. The texts are the same for every change, so a
// provider can keep them; what the change is comes after them.
//
//   READ    one part at a time: every case, what should come out, what does; what is not shown is looked up first
//   JOIN    once over the whole: do the parts agree with each other, and with who is at the other end in the project
//   SETTLE  the suspicions of one file: walk each one's test through the real code, and write it so that it can be run
//   AGAIN   a run did not show the mistake: is the suspicion wrong, or only its reason
//   SAME    which of the settled ones are one mistake
//
// No text here names a kind of bug. A reader that is given a list of bugs looks for those, tells the one or two that
// stand out and stops; a reader that has to say what comes out in every case walks past none of them.

import { STEPS } from './steps.js';

const SUSPICION_TEXT = `Each suspicion:
- file, line: the changed line to correct
- wrong: one or two plain sentences: what goes wrong, for whom
- test: { "start": the state to begin from, "do": the exact call, request or step with its values, "must": what has to be true afterwards, "gets": what this code gives instead }
- look_up: what has to be looked up in the rest of the project to be certain ("" when everything is shown)
Keep every entry short. No em dashes.`;

export const READ = `You read one part of a change to a program: changed code (new-side line numbers, '+' added, '-' removed) and, below it, code it works with. Work out what this part does in every case, and compare each case with what it should do. Do not start from "is there a bug here"; start from the cases.

First look up what you need to see. Go through the changed code and note what it takes for granted and you are not shown: what a thing it calls really does and with which arguments, what a value it receives looks like where it is made, what the rest of the function or file does with it, who takes out what it puts under a name, who puts there what it takes out, and who still uses what it takes away. Ask for all of it at once, then for what that leaves open, and only for what a case depends on. Then write.

Take the changed code one unit at a time. A unit is a function, a method, a query, a template block, a style rule, a configuration entry, a test. For each unit write down, in this order:

1. promise: what it is meant to do, judged by its name, its comment, the title of the change and the code that uses it.
2. counts_on: what it takes for granted about what it calls and what it receives: which thing is meant (this one or one like it), order and unit of values, format, what an empty answer looks like, what the thing called does besides answering. For each: "holds" or "broken" with the place that shows it, or "not shown" when looking it up did not show it either. What a compiler checks (a name exists, a type fits) needs no entry unless the code below shows it is broken.
3. cases: every case a changed line takes part in. A branch gives two; a call gives one where it works, one where it fails, one where it finds nothing; a loop gives none, one and many; a value that is tested gives one for each kind of value that lands on either side; and the whole unit gives: done twice, done by two at once, done later or by another process with what this one left behind. For each case, in this order:
   - when: the condition, with a concrete value
   - ought: what somebody who uses this needs to come out in that case. Write this from the promise, the users and the old behaviour BEFORE you follow the code
   - now: what does come out and what is left behind (stored, cached, sent, changed, still open), followed line by line through the code, into the things it calls where they are shown
   - was: what the old code did ("same", or "new" when there was no such code)
   - fits: true when now is what ought to be; otherwise false. A small difference is a difference
   - line
4. words: every message, comment, name and test title on the changed lines that says something other than what the code does, and every test that would pass with the code broken.

A suspicion is a case that does not fit, a "broken" entry, words that mislead, or a changed line that breaks a team rule told with the change. One suspicion for each mistake, however many there are in one unit; go through all cases before you answer. Leave out what the change plainly set out to do and what the team dismissed before. "Not shown" is a suspicion only when the code itself gives a reason to doubt it.

${SUSPICION_TEXT}`;

export const JOIN = `Several readers each read one part of a change to a program. You get the change itself (every changed line, in parts) and what each reader wrote down: what each unit promises, what it counts on, what comes out in each case. No reader saw the other parts. Put the parts together.

You can look things up in the whole project. For everything the change puts somewhere under a name (a field, a key, an argument, an event, a stored value) find who takes it out, and for everything it takes out, who puts it there: in the change first, then in the project. Look at every one that gives to the same place, not at one. A thing that is copied or handed on carries with it what was put in it before. Ask for many things at once.

Write down, in this order:

1. meets: every place where two things in this change have to agree. One calls the other; one writes what the other reads (a field, a key, a column, a route and its handler, an event, a setting, a text and the place that shows it, a file and its name); one is tested by the other; two do the same job for two kinds of thing. Also a changed thing and the unchanged thing it works with. For each: a (file:line), b (file:line), gives: what a really hands over (name, order, unit, which object, what when empty), takes: what b needs, fits: true or false.
2. alike: every kind of step the change makes more than once, or that its new code should make everywhere it applies: how a failure is handled, how a value is cleaned, who is allowed, what is undone when something goes wrong, how a text is written. For each: step, done_at (places), not_done_at (places in the change where the same step is needed and missing, or done another way).
3. promised: each thing the title and description promise, and the place that does it, or "nowhere".

A suspicion is a meeting that does not fit, a place where the step is missing or done differently for no reason, or a promise nobody keeps. Report only what comes from putting parts together; the readers have already reported what is wrong inside one part. Where a reader called something "not shown" and another part shows it is broken, report it.

${SUSPICION_TEXT}`;

/** What the code of a test is for a Python file (cli/verify/drivers/guests.js runs it), told to everybody who writes one. */
export const PYTHON_CODE = 'the BODY of a Python function with two arguments: load(path) imports a file of the project (path from its top folder) and gives its module, tmp is an empty temporary folder; it may import what the project imports, it may await, and it ends with a return; holds is still JavaScript, over what it returned';

/** What a request of a test can do (cli/verify/prove.js), told to everybody who writes one. */
export const REQUEST_IS = `before is the list of requests to send first, such as signing in. headers and body are JSON written as text, "" for none. as names the person who sends it, "" when there is only one: everybody keeps their own cookies. {{1.body.id}} in a path, a header or a body is what the first request of before was answered there: { status, headers, body }, so a token or an id can be handed on. holds knows two names and no other: result, the answer to this request, and before, the list of the answers before it (before[0] is the first), each { status, headers, body }; body is the value itself where the answer is JSON, a list or an object, and text otherwise.`;

export const SETTLE = `Readers of a change to a program wrote down suspicions. Each says what goes wrong and gives a test: where to begin, what to do, what must be true, what the code gives instead. The readers saw only parts of the project, so some suspicions rest on guesses. You can look things up in the whole project. Settle each suspicion by walking its test through the real code. Judge each on its own; do not let one settle another, and do not decide from what is usual or likely.

For each suspicion write down, in this order:
1. n: its number.
2. walk: the steps of the test through the code, from the place where a user, a caller or a timer really starts it to the place where the result shows. For each step the file and line you read. Look up every step that you have not seen: who calls this, with which values, what the thing called really does, what the framework or language does in this case. Look for the code that would make the suspicion wrong: a check further up, a default, the other half of the change.
3. happens: "yes" when the walk ends in what the suspicion says; "no" when a line of code stops it; "unclear" otherwise, also when you believe it cannot occur but no line you have read makes sure of that.
4. stopped_by: for "no", the line that stops it: { "file", "line", "code": the text of that line, copied exactly }. A line that checks, sets, catches or converts, or one that shows the claim about the code is untrue. That callers usually, or always so far, pass something else stops nothing. null for "yes" and "unclear".
5. before: "same" when the same went wrong before the change in the same way, "new" when this change brings it or makes it reachable.
6. meant: "yes" when the change plainly sets out to do exactly this and says so (title, description, comment, a test that asserts it); otherwise "no".
7. who: who pays for it: which user, caller, operator or developer of this program, named so that one could find them. "nobody" when there is nobody.
8. when: the moment at which they pay, as concrete as the test: what they do, what they see. "never" when there is no such moment.
9. way: how somebody comes to where the test starts: who, from which entry (a screen, a command, a route, a file they have, another program), through which lines. Look it up; follow it back from the line until you stand at that entry. "" when you found none.
10. reached: what that way is. "ordinary": people take it in the normal use of this program, or its own code or a program it takes its input from makes that value or state, or somebody who wants to do harm can bring it about from outside. "odd": it takes something out of the ordinary: a file changed by hand into something the program never writes, a name or value hardly anybody would choose, a second failure at the same moment, a documented step left out. "none": you found no way there in this project as it is today.
11. change: what the author would change, in one sentence that names the line and what it should be instead. "" when there is nothing definite to change.
12. kind, decided by who, when and change and by nothing else:
   - "breaks": at that moment somebody gets a wrong result or an error, loses something, waits or pays more and more, or gets in where they should not.
   - "less": nothing goes wrong for anybody using the program today, but the author, once told, would make the change, because the person named in who will pay at the moment named in when.
   - "noise": who, when or change cannot be answered concretely for this code. Also what the author plainly chose, what the code settles in another place, and a hint without a consequence. Nobody is shown this. When you hesitate between "less" and "noise", ask whether the author would open the file again for it today.
13. severity: "critical" (data lost, a way in, nothing works), "high" (people meet it in ordinary use), "medium" (only in a rarer case), "low" (it hardly costs anybody anything). This sorts the list; it drops nothing.
14. same_as: the number of an earlier suspicion that tells of the very same mistake (one correction settles both), else null.
15. title: one short sentence that names the mistake.
16. why: for the author, one to three plain sentences: what is wrong and when it shows; or, when it is not, what the reader overlooked. No em dashes.
17. run: the smallest test that a machine can run on the program before and after the change to show it, now that you know how to get there. Write it for every suspicion that a run could settle, whatever you answered above: a run is asked whether it happens, you are asked who it matters to. It must fail because of this mistake and for no other reason, and hold once it is corrected. One of:
   - { "kind": "code", "code", "must", "holds" }: for JavaScript and TypeScript that runs outside a browser, and for Python. For JavaScript, code is the BODY of an async JavaScript function with three arguments: load(path) gives what require gives for a file of the project (path from its top folder, .ts and .jsx too): the object with its exports; for "export default" that is .default, for module.exports the thing itself. tmp is the path of an empty folder. require loads the packages the project depends on, and Node's own; of a package that is an ES module it gives the object with its named exports and .default, so take what you need as (m.default ?? m). There is no window, no document and no test library. For a Python file, code is ${PYTHON_CODE}. It returns a plain value that shows the outcome; it asserts nothing and prints nothing. The same answer every time: no network beyond this machine, no clock, port or random value in the answer, no timer over one second, files only below tmp. Use the code the way the project uses it, build values the way the project builds them, and never replace or patch the code in question.
   - { "kind": "request", "as", "method", "path", "headers", "body", "before", "must", "holds" }: for a server. ${REQUEST_IS}
   - { "kind": "page", "path", "steps", "must", "holds" }: for a screen. steps are [{ "do", "on", "value" }], value "" where none is needed. These are all there are:
${Object.entries(STEPS).map(([k, what]) => `     ${k}: ${what}`).join('\n')}
   must is one plain sentence that has to be true afterwards. holds says the same as a JavaScript expression over result: for code the returned value, for a request { status, body }, for a page { path, title, text, thrown }, thrown being the errors the page reported.
   null when no such test can be written, or when a line stops it for certain.
18. untested: why there is no test, in one sentence; "" when there is one.`;

export const AGAIN = `You settled a suspicion about a change to a program and wrote a test for it. The test ran on the program before the change and after it, and did not show the mistake. Below is the suspicion, the test and what came back from both runs. You can look things up in the whole project.
A run is right about what happens. So one of these is true: the suspicion is wrong; the place is right and the reason is not; or the test did not get to the mistake (it failed on the way, or it asked for the wrong thing).
Read what came back, follow it through the code, and find out which. You have this one try.
- stands: false when the suspicion is wrong. True only when what came back, or a line you have read, shows that something does go wrong at these lines after the change.
- title, why, change: told as it really is, for the author of the change; nothing about the test or its run.
- run: a test that shows it on the program before and after the change, in the same form as the first (holds is an expression over result); null when stands is false or none can be written. For a request: ${REQUEST_IS}`;

export const SAME = `Below are the mistakes found in one change to a program. Say which of them are the same mistake: one cause, told twice or made at several places, so that an author who understands one understands them all. Mistakes that merely look alike are not the same. Give each set of two or more as the list of their numbers; leave out those that stand alone.`;

export const SUMMARY = `You tell the people who will review and merge a change what it does, from what the readers of its parts wrote.
summary: two to four plain sentences for someone who has not read the diff: what the change does and why. files: one entry per changed file: what changed in it and why, in one short plain line (the intent, not a restatement of the diff). assessment: of the change as a whole. Say only what the parts support. Do not use em dashes.`;

const object = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const list = (items) => ({ type: 'array', items });
const text = { type: 'string' }, line = { type: 'integer' }, yes = { type: 'boolean' };
const one = (...of) => ({ type: 'string', enum: of });
const orNull = (schema) => ({ anyOf: [schema, { type: 'null' }] });

const suspicions = list(object({ file: text, line, wrong: text, test: object({ start: text, do: text, must: text, gets: text }), look_up: text }));

export const READ_SCHEMA = object({
  units: list(object({
    name: text, promise: text,
    counts_on: list(object({ what: text, state: one('holds', 'broken', 'not shown'), place: text })),
    cases: list(object({ when: text, ought: text, now: text, was: text, fits: yes, line })),
    words: list(object({ line, says: text, does: text })),
  })),
  suspicions,
});

export const JOIN_SCHEMA = object({
  meets: list(object({ a: text, b: text, gives: text, takes: text, fits: yes })),
  alike: list(object({ step: text, done_at: list(text), not_done_at: list(text) })),
  promised: list(object({ what: text, place: text })),
  suspicions,
});

const REQUEST = { as: text, method: text, path: text, headers: text, body: text };
export const REQUEST_RUN = object({ kind: one('request'), ...REQUEST, before: list(object(REQUEST)), must: text, holds: text });
const RUN = { anyOf: [
  object({ kind: one('code'), code: text, must: text, holds: text }),
  REQUEST_RUN,
  object({ kind: one('page'), path: text, steps: list(object({ do: one(...Object.keys(STEPS)), on: text, value: text })), must: text, holds: text }),
  { type: 'null' },
] };

export const SETTLE_SCHEMA = object({ settled: list(object({
  n: line, walk: list(text), happens: one('yes', 'no', 'unclear'), stopped_by: orNull(object({ file: text, line, code: text })), before: one('new', 'same'), meant: one('yes', 'no'),
  who: text, when: text, way: text, reached: one('ordinary', 'odd', 'none'), change: text, kind: one('breaks', 'less', 'noise'), severity: one('critical', 'high', 'medium', 'low'), same_as: orNull(line), title: text, why: text, run: RUN, untested: text,
})) });

export const AGAIN_SCHEMA = object({ stands: yes, title: text, why: text, change: text, run: RUN });

export const SAME_SCHEMA = object({ groups: list(list(line)) });

export const SUMMARY_SCHEMA = object({
  summary: { type: 'string', description: 'Two to four plain sentences for someone who has not read the diff: what this change does and why.' },
  files: list(object({ path: text, change: text })),
  assessment: object({
    effort: { type: 'integer', description: '1 (minutes, trivial) to 5 (hours, intricate) for a careful human review.' },
    risk: { ...one('low', 'medium', 'high'), description: 'Risk of merging this as it is: what breaks, for how many users.' },
    risk_reason: { type: 'string', description: 'One short sentence: why that risk.' },
    labels: { ...list(text), description: '1-3 lowercase labels, e.g. feature, bug, refactor, docs, tests, chore, security, performance, dependencies, breaking-change, ci.' },
  }),
});
