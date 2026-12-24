// How things of a library, and places, are said.
import { OBJECT } from '../ports/trace.mjs';

/** The name of something of a library: `useState`, `z.object.()`. */
export const nameOf = (x) => [x.name, ...x.path.map((p) => (p.call ? '()' : p))].filter((p) => p !== '*' && p !== 'default' && p !== OBJECT && !(x.from === null && (p === 'window' || p === 'globalThis' || p === 'self'))).join('.');
export const placeOf = ({ path, line, col, endLine, endCol }) => ({ path, line, col, ...(endLine ? { endLine, endCol } : {}) });
