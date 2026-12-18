// Run by `npm publish` (prepublishOnly). Refuses a publish that would ship something broken:
// a README placeholder, or a dependency on a local file (@thewrkr/review, @thewrkr/security and @thewrkr/config are
// file: dependencies until they are published; switch them to their registry versions first).
// `npm publish --dry-run` only warns, so the package contents can be checked any time.
import { readFileSync } from 'node:fs';

const dry = process.env.npm_config_dry_run === 'true';
const problems = [];
if (/(^|[^$]){{/.test(readFileSync('README.md', 'utf8'))) problems.push('README.md still has a {{placeholder}}: fill it before publishing');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
for (const [name, spec] of Object.entries({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
  if (/^(file|link):/.test(spec)) problems.push(`${name} is "${spec}": publish it, then depend on its registry version`);
}
for (const p of problems) console.error(`${dry ? 'warning' : 'error'}: ${p}`);
if (problems.length && !dry) process.exit(1);
