import {createHash} from 'node:crypto';
import {MODULE_ADAPTER_MANIFESTS, MODULE_BINDING_ANALYSERS, moduleBindingCandidates} from '@thewrkr/worlds-intake/module/module-world-discovery';

/**
 * Module-tier discovery for the dynamic languages (Python, Ruby, PHP): every
 * repository file of the entry's source closure is an importer, and each
 * binding it imports and calls through is a candidate, proven by the same
 * per-file analysis as a function world (python-, ruby-, php-module-discovery).
 * A binding is cut in its own importer only, so a binding of a file the
 * entry reaches through other files is admitted on its own, like the entry's.
 *
 * PHP code reaches classes through Composer's autoloader rather than
 * `require`, so a PHP closure also follows each `use` import to the one
 * repository file whose path ends in the class's trailing namespace segments
 * (PSR-4).
 */
const EXTENSIONS = Object.freeze({python: ['.py'], ruby: ['.rb'], php: ['.php']});
const LIMIT = 200;

function discoverer(language) {
  return function discover({closure, files, read}) {
    const manifest = MODULE_ADAPTER_MANIFESTS[language];
    const importers = language === 'php' ? phpClosure(closure, files, read) : closure.filter(file => EXTENSIONS[language].some(extension => file.endsWith(extension)));
    const candidates = [], gaps = [], bindings = [];
    if (importers.length > LIMIT) gaps.push({code: 'scan-capped', detail: `The source closure has more than ${LIMIT} ${language} files; bindings of the files beyond are not inventoried.`, anchors: []});
    const source = {files: [...files], read};
    for (const importer of importers.slice(0, LIMIT)) {
      const bytes = read(importer);
      const analysis = MODULE_BINDING_ANALYSERS[language](bytes.toString('utf8'), {entryPath: importer, source});
      const proven = moduleBindingCandidates({language, manifest, importer, sourceDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, analysis});
      candidates.push(...proven.candidates); gaps.push(...proven.gaps); bindings.push(...proven.bindings);
    }
    return {candidates, gaps, bindings};
  };
}

/** The PHP closure plus every repository class a `use` import of a closure file names by its PSR-4 path. */
function phpClosure(closure, files, read) {
  const all = [...files].filter(file => file.endsWith('.php') && !/(?:^|\/)vendor\//u.test(file));
  const found = new Set(closure.filter(file => file.endsWith('.php')));
  const queue = [...found];
  while (queue.length && found.size <= LIMIT) {
    const file = queue.shift();
    const text = read(file).toString('utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|#(?!\[)[^\n]*/gu, '');
    for (const match of text.matchAll(/(?:^|[;{}]|<\?php)\s*use\s+(?:function\s+)?([^;(]+);/gmu)) {
      const group = /^([\\\w]+?)\\?\{([^}]*)\}$/u.exec(match[1].trim());
      const names = group ? group[2].split(',').map(item => `${group[1].replace(/\\$/u, '')}\\${item.trim()}`) : match[1].split(',');
      for (const name of names) {
        const segments = name.trim().split(/\s+as\s+/iu)[0].trim().replace(/^\\/u, '').split('\\');
        for (let keep = segments.length - 1; keep >= 1; keep -= 1) {
          const tail = `${segments.slice(segments.length - keep).join('/')}.php`;
          const hits = all.filter(item => item === tail || item.endsWith(`/${tail}`));
          if (hits.length === 1) { if (!found.has(hits[0])) { found.add(hits[0]); queue.push(hits[0]); } break; }
          if (hits.length > 1) break;
        }
      }
    }
  }
  return [...found].sort();
}

export const source = new URL(import.meta.url);
export const python = Object.freeze({discover: discoverer('python'), source});
export const ruby = Object.freeze({discover: discoverer('ruby'), source});
export const php = Object.freeze({discover: discoverer('php'), source});
