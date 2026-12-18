// Dev: what Orca's say-all says on one benchmark page.
//   node engine/visual/tools/orca-said.mjs w3c-bad WAI/demos/bad/before/home.html
import { Orca, transcribe } from '../../sr/index.js';
import { BENCH } from '../serve.js';
const [bench, pg] = process.argv.slice(2);
const sr = await Orca.start({ network: 'offline', fixtures: BENCH[bench].root });
const tr = await transcribe(sr, `fixture:${pg}`, { passes: ['sayAll'] });
console.log('opened:', tr.opened.text.slice(0, 300));
const st = tr.passes.sayAll.steps;
console.log('steps', st.length, 'ms', tr.passes.sayAll.ms);
console.log(st.map((s) => s.text).join('\n').slice(0, 3000));
await sr.close();
