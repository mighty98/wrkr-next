// Unified diff parser: turns `git diff` output into files -> hunks -> lines,
// with old and new line numbers on every line so findings can be anchored.

export function parseDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldLine = 0;
  let newLine = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      file = { oldPath: m ? m[1] : null, newPath: m ? m[2] : null, status: 'modified', binary: false, hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    if (!hunk) {
      if (line.startsWith('new file mode')) file.status = 'added';
      else if (line.startsWith('deleted file mode')) file.status = 'deleted';
      else if (line.startsWith('rename from ')) { file.status = 'renamed'; file.oldPath = line.slice(12); }
      else if (line.startsWith('rename to ')) file.newPath = line.slice(10);
      else if (line.startsWith('Binary files ')) file.binary = true;
      else if (line.startsWith('--- ')) { const p = line.slice(4); if (p !== '/dev/null') file.oldPath = stripPrefix(p); }
      else if (line.startsWith('+++ ')) { const p = line.slice(4); if (p !== '/dev/null') file.newPath = stripPrefix(p); }
    }
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (h) {
      hunk = {
        oldStart: +h[1], oldLines: h[2] === undefined ? 1 : +h[2],
        newStart: +h[3], newLines: h[4] === undefined ? 1 : +h[4],
        header: h[5].trim(), lines: [],
      };
      file.hunks.push(hunk);
      oldLine = hunk.oldStart;
      newLine = hunk.newStart;
      continue;
    }
    if (!hunk) continue;
    const c = line[0];
    if (c === '+') hunk.lines.push({ type: '+', text: line.slice(1), newLine: newLine++ });
    else if (c === '-') hunk.lines.push({ type: '-', text: line.slice(1), oldLine: oldLine++ });
    else if (c === ' ') hunk.lines.push({ type: ' ', text: line.slice(1), oldLine: oldLine++, newLine: newLine++ });
    else if (c === '\\') continue; // "\ No newline at end of file"
    else if (line === '' && i === lines.length - 1) continue;
  }
  for (const f of files) {
    if (f.status === 'deleted') f.path = f.oldPath; else f.path = f.newPath;
    f.added = 0; f.removed = 0;
    for (const hk of f.hunks) for (const l of hk.lines) { if (l.type === '+') f.added++; else if (l.type === '-') f.removed++; }
  }
  return files;
}

function stripPrefix(p) {
  return p.replace(/^[ab]\//, '');
}

/** Set of new-side line numbers that the diff adds (the only lines a PR review comment may target safely). */
export function addedLines(file) {
  const s = new Set();
  for (const h of file.hunks) for (const l of h.lines) if (l.type === '+') s.add(l.newLine);
  return s;
}

/** Set of new-side line numbers visible in the diff (added or context). */
export function visibleLines(file) {
  const s = new Set();
  for (const h of file.hunks) for (const l of h.lines) if (l.newLine) s.add(l.newLine);
  return s;
}

/** Letters of one line that a reader is given: a minified file is one line with a library on it. What is left out is counted. */
export const WIDE = 2000;
export const short = (text) => (text.length > WIDE ? `${text.slice(0, WIDE)} ... (${text.length - WIDE} more letters)` : text);

/** Render a hunk with new-side line numbers, the format the reviewer model reads. */
export function renderHunk(h) {
  const out = [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@ ${h.header}`];
  for (const l of h.lines) {
    const n = l.type === '-' ? '    ' : String(l.newLine).padStart(4);
    out.push(`${n} ${l.type}${short(l.text)}`);
  }
  return out.join('\n');
}
