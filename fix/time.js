// How long a run may take: said before it starts, and again with the measured time of a page once that is known.

/** Of one page, the time its controls are pressed for: those that are asked about, the others, what is free after something was taken away, and where the keyboard may not get to one, the walk and Enter on what it gets to. */
export const PRESS_ROOM = 120_000;
const PARTS = 5;

/**
 * The most measurements a run can make. rounds: of one set (index.js ROUNDS), isolation: --max-isolation, agent: a set of the model's
 * second edits comes on top. full: of every page, part: of the pages where something went wrong (each time something did, both sides once more).
 */
export function measurements({ rounds, isolation, agent = false }) {
  const full = (agent ? 2 : 1) * (1 + rounds) + 1; // (each set together, then as it is delivered; at the end without the suggestions)
  return { usual: 2, full, part: 3 * isolation + 2 * full };
}

const span = (s) => (s < 90 ? `${Math.ceil(s)} seconds` : s < 5400 ? `${Math.ceil(s / 60)} minutes` : `${(s / 3600).toFixed(1)} hours`);
const TOP = "On top of that come your tests, the pictures of each round and the model's answers.";

/** Before anything is measured: how much there may be, and what ends it. */
export const beforeRun = ({ pages, minutes, ...of }) => {
  const n = measurements(of);
  return [
    minutes ? `time: no measurement of a change and no press starts after ${minutes} minutes (--max-minutes); what was not done because of it is said` : 'time: no limit is set (--max-minutes N sets one)',
    `  at worst: ${n.full + 1} measurements of up to ${pages} pages, ${n.part} of some of them, and ${PARTS * PRESS_ROOM / 60_000} minutes of presses on each page with a control that has no name or that the keyboard may not get to, ${PRESS_ROOM / 60_000} more for the other places of those. ${TOP}`,
  ];
};

/** Once the first measurement was made: the same in time. first: its seconds, press: on how many pages controls are pressed. */
export const afterFirst = ({ first, press, ...of }) => {
  const n = measurements(of), presses = press ? (PARTS * press + 1) * PRESS_ROOM / 1000 : 0;
  return `time: the first measurement took ${span(first)}. When every change holds, ${n.usual} more follow: about ${span(n.usual * first)}. At worst ${n.full} more and ${n.part} of some pages: ${span((n.full + n.part) * first)}${press ? `; presses on ${press} page${press === 1 ? '' : 's'}: at most about ${span(presses)}` : ''}. ${TOP}`;
};
