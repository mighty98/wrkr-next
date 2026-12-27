const MINUTE = 60_000;
export function begin(over) {
  const until = Date.now() + 5 * MINUTE;
  setTimeout(() => over('You were signed out'), 5 * MINUTE);
  return until;
}
