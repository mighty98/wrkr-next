/** What is left of a session, in ms: one that runs has an end, one that was paused a rest. */
export const left = (session, now) => Math.max(0, session.end ? session.end - now : session.rest);

export function clock(ms) {
  const s = Math.round(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export const open = (tasks) => tasks.filter((t) => !t.done).length;
