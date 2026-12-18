// Bloat detection: code the PR adds that makes the codebase bigger without
// making it better. Deterministic and free (no model): dead code, duplicated
// blocks, pass-through wrappers, over-long functions, unused dependencies and
// common AI-slop patterns. Reported apart from bugs, never mixed with them.
import crypto from 'node:crypto';
import { langOf, isTest, isCode, isConfig, isGenerated } from '../source/lang.js';
import { grepWord, grepMany } from '../source/git.js';

const ENTRY = /^(main|__\w+__|setUp|tearDown|constructor|render|init|handler|default|configure|register|ready|setup|teardown|on[A-Z]\w*|handle[A-Z]\w*|test\w*|Test\w*|Benchmark\w*|Example\w*|get[A-Z]\w*Props|generate\w*|loader|action|middleware)$/;

export async function detectBloat(repo, files, analysis, cfg = {}) {
  const out = [];
  const maxFn = cfg.maxFunctionLines || 80;
  const added = (f) => f.hunks.flatMap((h) => h.lines.filter((l) => l.type === '+'));

  for (const f of files) {
    if (f.binary || f.status === 'deleted' || isGenerated(f.path)) continue;
    const lang = langOf(f.path);
    const lines = added(f);
    if (!lines.length) continue;
    const test = isTest(f.path);

    if (isCode(f.path) && !isConfig(f.path)) slop(f.path, lines, lang, test, out);
    if (/(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|go\.mod|Gemfile|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?)$/.test(f.path)) await unusedDeps(repo, f, lines, out);
    if (!isCode(f.path) || isConfig(f.path) || test) continue;

    const newSyms = analysis.changedSymbols.filter((s) => s.file === f.path && s.change === 'added');
    for (const s of newSyms) {
      const len = s.end - s.start + 1;
      if (s.kind !== 'type' && len > maxFn) {
        out.push(item('long-function', f.path, s.start, `New function \`${s.name}\` is ${len} lines long.`, `Functions over ${maxFn} lines are hard to review and test; split by responsibility.`));
      }
      // dead code: nothing references it
      if (s.name.length >= 3 && !ENTRY.test(s.name) && !(s.kind === 'method' && !s.name.startsWith('_'))) {
        const hits = repo.refs(s.name, lang, { maxHits: 20 });
        const others = hits.filter((h) => !(h.file === f.path && h.line >= s.start && h.line <= s.end));
        const decorated = /^\s*@/.test(repo.slice(f.path, s.start - 1, s.start - 1));
        if (!others.length && !decorated && !/export\s+default/.test(repo.slice(f.path, s.start, s.start))) {
          out.push(item('dead-code', f.path, s.start, `\`${s.name}\` is added but never referenced anywhere in the repo.`, 'Unused code is still code to read, test and maintain. Remove it or wire it up.'));
        }
      }
      // pass-through wrapper: the body is one call with the same arguments
      if (s.kind !== 'type') {
        const body = repo.slice(f.path, s.start, s.end).split('\n').slice(1)
          .map((x) => x.trim()).filter((x) => x && !/^(#|\/\/|\/\*|\*|"""|''')/.test(x) && !/^[{}]\)?;?$/.test(x) && !/^end$/.test(x));
        if (body.length === 1) {
          const m = /^(?:return\s+)?(?:await\s+)?([\w.]+)\(([^()]*)\);?$/.exec(body[0]);
          const params = paramsOf(s.signature);
          if (m && params.length && sameArgs(m[2], params)) {
            out.push(item('needless-abstraction', f.path, s.start, `\`${s.name}\` only forwards its arguments to \`${m[1]}\`.`, 'A wrapper that adds no behavior is one more name to learn; call the target directly.'));
          }
        }
      }
    }
    // grown functions
    for (const s of analysis.changedSymbols.filter((x) => x.file === f.path && x.change !== 'added' && x.start && x.oldStart)) {
      const len = s.end - s.start + 1;
      const before = s.oldEnd - s.oldStart + 1;
      if (s.kind !== 'type' && len > maxFn && len - before >= 20) {
        out.push(item('long-function', f.path, s.start, `\`${s.name}\` grows from ${before} to ${len} lines in this PR.`, 'Consider extracting the new part into its own function.'));
      }
    }
  }
  await duplicates(repo, files, out);
  // stable order, one item per (kind,file,line)
  const seen = new Set();
  return out.filter((b) => { const k = `${b.kind}|${b.file}|${b.line}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map((b, i) => ({ id: `B${i + 1}`, ...b }));
}

function item(kind, file, line, message, why) {
  return { kind, file, line, message, why };
}

function paramsOf(sig) {
  const m = /\(([^)]*)\)/.exec(sig || '');
  if (!m) return [];
  return m[1].split(',').map((p) => p.trim().replace(/^(self|cls)$/, '').split(/[:=\s]/)[0].replace(/^[*&.]+/, '')).filter(Boolean);
}
function sameArgs(args, params) {
  const a = args.split(',').map((x) => x.trim().replace(/^[*&.]+/, '')).filter(Boolean);
  return a.length === params.length && a.every((x, i) => x === params[i]);
}

const SLOP = [
  { re: /^\s*print\(/, kind: 'slop', msg: 'Debug print left in.', why: 'Stray prints leak into logs; use the logger or remove.', notIn: /(cli|cmd|scripts?|bin|tools?|management\/commands)\/|__main__|setup\.py/, lang: 'python' },
  { re: /\bconsole\.(log|debug)\(|^\s*debugger;?\s*$|\bbinding\.pry\b|\bbyebug\b|\bpdb\.set_trace\(|\bbreakpoint\(\)|\bSystem\.out\.println\(|\bfmt\.Print(ln|f)?\(|\bdump\(|\bvar_dump\(/, kind: 'slop', msg: 'Debug output left in.', why: 'Debug prints leak into logs and hide real output.', notIn: /(cli|cmd|scripts?|bin|tools?)\// },
  { re: /\b(TODO|FIXME|XXX|HACK)\b|implement (this|later|me)|not implemented yet|placeholder/i, kind: 'slop', msg: 'Placeholder or TODO added.', why: 'Unfinished work merged as if finished; track it in an issue or finish it.' },
  { re: /except\s*(Exception)?\s*:\s*pass\b|catch\s*\([^)]*\)\s*\{\s*\}|rescue\s*(=>\s*\w+)?\s*;?\s*end|if err != nil \{\s*\}/, kind: 'slop', msg: 'Error swallowed silently.', why: 'Failures disappear instead of surfacing; handle, log or rethrow.' },
  { re: /@ts-ignore|@ts-nocheck|as any\b|:\s*any\b|# type: ignore|eslint-disable|noqa\b|@SuppressWarnings|nolint/, kind: 'slop', msg: 'Type or lint check switched off.', why: 'Silencing the checker hides the bug it was pointing at.' },
];

function slop(file, lines, lang, test, out) {
  if (test) return;
  let commented = [];
  const flushCommented = () => {
    if (commented.length >= 3) out.push(item('slop', file, commented[0].newLine, `Commented-out code (${commented.length} lines).`, 'Version control keeps old code; dead comments rot.'));
    commented = [];
  };
  for (const l of lines) {
    const t = l.text;
    for (const s of SLOP) {
      if (s.re.test(t) && !(s.notIn && s.notIn.test(file)) && (!s.lang || s.lang === lang)) { out.push(item(s.kind, file, l.newLine, s.msg, s.why)); break; }
    }
    const c = /^\s*(#|\/\/)\s?(.*)$/.exec(t);
    if (c && /[;{}=()]|\breturn\b|\bdef\b|\bif\b.*:|\bconst\b|\blet\b/.test(c[2]) && !/https?:|eslint|noqa|type:|TODO|NOTE|e\.g\./.test(c[2])) commented.push(l);
    else flushCommented();
    // comment that restates the next line ("# increment counter", "// return result")
    const r = /^\s*(#|\/\/)\s*(set|get|return|increment|decrement|call|create|initialize|loop over|iterate over|check if|add|import)s?\b(.{0,40})$/i.exec(t);
    if (r && t.length < 60) out.push(item('slop', file, l.newLine, 'Comment restates the code.', 'Comments should say why, not what the next line already says.'));
  }
  flushCommented();
}

async function unusedDeps(repo, f, lines, out) {
  const names = [];
  for (const l of lines) {
    let m;
    if (/package\.json$/.test(f.path) && (m = /^\s*"(@?[\w./-]+)"\s*:\s*"[~^<>=*\d]/.exec(l.text))) names.push([m[1], l.newLine, ['*.js', '*.ts', '*.tsx', '*.jsx', '*.mjs', '*.cjs', '*.vue', '*.svelte', '*.json']]);
    else if (/requirements[^/]*\.txt$/.test(f.path) && (m = /^\s*([A-Za-z0-9_.-]+)\s*(?:[=<>~!]|$)/.exec(l.text))) names.push([m[1], l.newLine, ['*.py', '*.cfg', '*.toml', '*.ini']]);
    else if (/go\.mod$/.test(f.path) && (m = /^\s*(?:require\s+)?([\w.-]+\.[\w./-]+)\s+v[\d.]/.exec(l.text)) && !/\/\/ indirect/.test(l.text)) names.push([m[1], l.newLine, ['*.go']]);
  }
  for (const [name, line, specs] of names.slice(0, 15)) {
    if (/^@types\/|eslint|prettier|typescript|jest|vitest|mocha|pytest|black|ruff|mypy|flake8|isort|coverage/.test(name)) continue;
    const probe = /requirements|pyproject/.test(f.path) ? name.replace(/-/g, '_').toLowerCase() : name;
    const hits = grepWord(repo.root, repo.headOnDisk ? 'WORKTREE' : repo.head, probe, { pathspecs: specs, maxHits: 5 })
      .filter((h) => !/package(-lock)?\.json$|requirements|go\.(mod|sum)$|pyproject\.toml$/.test(h.file));
    if (!hits.length) out.push(item('unused-dependency', f.path, line, `Dependency \`${name}\` is added but nothing imports it.`, 'Every dependency adds install time, attack surface and upgrade work.'));
  }
}

/** Blocks of >= 6 meaningful added lines that already exist elsewhere (in the PR or the repo). */
async function duplicates(repo, files, out) {
  const W = 6;
  const windows = new Map();
  const normLine = (t) => t.trim().replace(/\s+/g, ' ');
  const meaningful = (t) => { const n = normLine(t); return n.length > 12 && !/^(import|from|#|\/\/|\*|\/\*|[{}()[\];,]+$|end$|return;?$|else|}\s*else)/.test(n); };
  const fileAdded = [];
  for (const f of files) {
    if (f.binary || f.status === 'deleted' || isGenerated(f.path) || !isCode(f.path) || isConfig(f.path) || isTest(f.path)) continue;
    const seq = f.hunks.flatMap((h) => h.lines.filter((l) => l.type === '+' && meaningful(l.text)));
    fileAdded.push([f, seq]);
    for (let i = 0; i + W <= seq.length; i++) {
      if (seq[i + W - 1].newLine - seq[i].newLine > W * 3) continue;
      const h = crypto.createHash('sha1').update(seq.slice(i, i + W).map((l) => normLine(l.text)).join('\n')).digest('hex');
      if (!windows.has(h)) windows.set(h, []);
      windows.get(h).push({ file: f.path, line: seq[i].newLine });
    }
  }
  const reported = new Set();
  for (const [, locs] of windows) {
    if (locs.length < 2) continue;
    const [a, b] = locs;
    const k = `${a.file}:${b.file}`;
    if (reported.has(k)) continue;
    reported.add(k);
    out.push(item('duplicate', b.file, b.line, `This block repeats code the PR also adds at ${a.file}:${a.line}.`, 'Two copies drift apart; extract one shared function.'));
  }
  // against the rest of the repo: grep the most distinctive line of each new block
  // all anchors in one grep pass
  const probes = [];
  for (const [f, seq] of fileAdded) {
    for (let i = 0; i + W <= seq.length && probes.length < 40; i += W) {
      const block = seq.slice(i, i + W);
      if (block[W - 1].newLine - block[0].newLine > W * 3) continue;
      const anchor = block.map((l) => l.text.trim()).sort((x, y) => y.length - x.length)[0];
      if (anchor.length < 30) continue;
      probes.push({ f, block, anchor });
    }
  }
  if (!probes.length) return;
  const exts = [...new Set(probes.map((p) => `*${p.f.path.slice(p.f.path.lastIndexOf('.'))}`))];
  const allHits = await grepMany(repo.root, repo.headOnDisk ? 'WORKTREE' : repo.head, [...new Set(probes.map((p) => p.anchor))], exts, { word: false });
  for (const { f, block, anchor } of probes) {
    {
      const hits = allHits.filter((h) => h.text.includes(anchor) && h.file !== f.path && !isTest(h.file)).slice(0, 6);
      for (const h of hits.slice(0, 2)) {
        const src = repo.read(h.file, 'head');
        if (!src) continue;
        const other = src.split('\n').map(normLine);
        const blockN = block.map((l) => normLine(l.text));
        const idx = other.indexOf(normLine(anchor));
        const windowSet = new Set(other.slice(Math.max(0, idx - 12), idx + 12));
        const same = blockN.filter((x) => windowSet.has(x)).length;
        if (same >= W - 1) {
          out.push(item('duplicate', f.path, block[0].newLine, `This block duplicates existing code at ${h.file}:${idx + 1}.`, 'Reuse the existing code instead of copying it; copies drift apart.'));
          break;
        }
      }
    }
  }
}
