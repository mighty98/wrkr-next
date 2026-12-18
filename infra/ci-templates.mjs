// Rewrites ci/*.yml from cli/ci-templates.js, so the files to copy by hand equal what `wrkr init` writes.
import { writeFileSync } from 'node:fs';
import { CI_FILES } from '../cli/ci-templates.js';

for (const [name, make] of Object.entries(CI_FILES)) {
  writeFileSync(new URL(`../ci/${name}`, import.meta.url), make());
  console.log(`ci/${name}`);
}
