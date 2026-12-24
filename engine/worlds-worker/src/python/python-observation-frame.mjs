/** The observer writes a newline before its frame because a CLI is allowed to
 * finish stdout without one. Remove only that delimiter and the frame itself;
 * the product's exact stdout remains available for independent comparison. */
export function extractPythonObservationFrame(logs, prefix) {
  if (typeof logs !== 'string' || !prefix.startsWith('WORLDS_') || !prefix.endsWith('=')) throw Error('Invalid Python observation transport');
  const marker = `\n${prefix}`;
  const leading = logs.startsWith(prefix);
  const start = leading ? 0 : logs.indexOf(marker);
  const frameStart = start + (leading ? prefix.length : marker.length);
  if (start < 0 || logs.indexOf(marker, frameStart) >= 0) throw Error('Missing or ambiguous Python observation frame');
  const terminator = logs.indexOf('\n', frameStart);
  const end = terminator < 0 ? logs.length : terminator;
  if (end - start > 1048576) throw Error('Oversized Python observation frame');
  return { frame: logs.slice(frameStart, end), logs: logs.slice(0, start) + (terminator < 0 ? '' : logs.slice(end + 1)) };
}
