// The tool verify_change as a program of its own, for a server that has to live on (cli/mcp.js; why: watch.js).
import { defaultDeps, makeTools } from '../mcp-tools.js';
import { inside, tell } from './watch.js';

const { args, hear } = await inside();   // hear: somebody follows it while it runs
tell({ check: 'verify' });
const result = await makeTools({ ...defaultDeps(), ...(hear ? { hear: (seen) => tell({ seen }) } : {}) }).find((t) => t.name === 'verify_change').run(args);
await tell({ result });
process.exit(0);
