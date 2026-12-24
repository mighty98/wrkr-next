// Quick manual check: node engine/sr/smoke.mjs [url|fixture:file] [command ...]
//   LOGS=orca-debug.log:PATTERN prints matching lines of a container log at the end.
import { Orca } from './orca.js';
const [url = 'fixture:structure-ok.html', ...cmds] = process.argv.slice(2);
const sr = await Orca.start({ network: url.startsWith('http://127.0.0.1') ? 'loopback' : 'offline', log: !!process.env.LOG });
try {
  const o = await sr.open(url);
  console.log('open:', o.speech.map((u) => u.text).join(' | '));
  for (const c of cmds.length ? cmds : ['top', 'nextHeading', 'nextHeading', 'nextHeading', 'nextLandmark', 'tab', 'tab', 'sayAll']) {
    const s = await sr.press(c);
    console.log(`${c} (${s.ms}ms):`, s.speech.map((u) => u.text).join(' | '), '@', s.where?.caret?.path, '/', s.where?.focus?.path);
  }
  if (process.env.LOGS) {
    const [name, grep, bytes] = process.env.LOGS.split(':');
    console.log((await sr.request('log', { name, grep, bytes: Number(bytes) || 20000 })).text);
  }
} finally { await sr.close(); }
