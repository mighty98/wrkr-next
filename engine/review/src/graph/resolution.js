// The resolution quality of a graph edge or fact: HOW the engine knows the
// relationship is real. A finding is only as trustworthy as the weakest edge it
// rests on, so confidence is capped by resolution — a guessed (lexical) edge can
// only ever yield a suggestion, never an assertion. This is the honest-confidence
// substrate the confidence ledger builds on; nothing may claim a false green.
//
// Levels, strongest first:
//   exact    type/compiler/LSP-resolved — the symbol is THE one, not a namesake.
//            (The semantic-depth tier produces these; none are emitted yet.)
//   checked  a deterministic check resolved the real file/export (e.g. an import a
//            module genuinely does not export). Low false-positive by construction.
//   parsed   read straight from the parse of the changed code itself (e.g. a
//            signature/body delta). Accurate about the change; says nothing about
//            cross-file edges.
//   lexical  a bare-name reference match. May hit an unrelated same-named symbol —
//            a guess, not a resolved edge.

export const RESOLUTION = Object.freeze({
  exact: 'exact',
  checked: 'checked',
  parsed: 'parsed',
  lexical: 'lexical',
});

const RANK = { exact: 4, checked: 3, parsed: 2, lexical: 1 };

// The most confidence a finding resting on an edge of this resolution may claim.
// `lexical` is capped below the assertion line (< 0.6) so a guessed edge is only
// ever a suggestion.
const CAP = { exact: 1.0, checked: 0.95, parsed: 0.85, lexical: 0.55 };

/** Numeric rank of a resolution level (0 when unknown), strongest highest. */
export function rankOf(level) { return RANK[level] ?? 0; }

/**
 * The weakest resolution among the edges a finding depends on — its honest
 * ceiling. Returns null when none of the inputs is a known resolution level.
 */
export function worst(levels) {
  let w = null;
  for (const l of levels) {
    if (!(l in RANK)) continue;
    if (w === null || RANK[l] < RANK[w]) w = l;
  }
  return w;
}

/** The confidence ceiling implied by a resolution level (1 = no cap when unknown). */
export function confidenceCap(level) { return CAP[level] ?? 1; }

/**
 * Cap a confidence by the weakest edge a finding rests on. With no known
 * resolution among `levels`, the confidence is returned unchanged.
 */
export function capConfidence(confidence, levels) {
  const w = worst(levels);
  return w === null ? confidence : Math.min(confidence, CAP[w]);
}
