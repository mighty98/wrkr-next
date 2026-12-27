// Which requests an app answers with the changed code. An app without screens is used by its requests, and what was asked of
// it on both sides is what was checked.
import { WORKTREE, openProject } from '../../engine/graph/project.mjs';
import { changedLines } from './ran.js';

const some = (l) => `${l.slice(0, 3).join(', ')}${l.length > 3 ? ` and ${l.length - 3} more` : ''}`;

/**
 * What of the change stands behind requests nobody asked, as a sentence; null when no request leads to it. Asked of both
 * versions, for a route that was taken out is in the old one only. What the graph could not follow is said: then nobody
 * knows that no request leads there.
 */
export async function unasked(root, base, files) {
  const routes = new Set(), lost = [];
  try {
    const lines = changedLines(root, base, files);
    for (const [side, ref] of [['base', base], ['head', WORKTREE]]) {
      const got = (await openProject(root, ref)).impact(new Map([...lines].map(([p, l]) => [p, l[side]])));
      for (const { port } of got.ports) if (port.side === 'gives') routes.add(port.title);
      lost.push(...got.unseen.calls.map((c) => `${c.path}:${c.line}`)); if (got.unseen.left) lost.push(`${got.unseen.left} functions`);
    }
  } catch (e) { return `which requests lead to the change could not be read: ${e.message}`; }
  const l = [...routes];
  if (l.length) return `${some(l)} ${l.length === 1 ? 'was' : 'were'} not asked`;
  return lost.length ? `no request was found that leads to the change, and not all that may use it could be followed (${some([...new Set(lost)])})` : null;
}
