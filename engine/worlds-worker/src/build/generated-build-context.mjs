import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {MAX_GENERATED_RECIPE_BYTES} from '@thewrkr/worlds-store/core/source-build-limits';
export const GENERATED_CONTEXT_NAME='pw-owned-embedded';
// Decode only the exact worker-owned literal writer grammar. Repository recipes
// never enter this transformation. The digest in each mount binds its bytes.
export function prepareGeneratedBuildContext(recipe){
 if(typeof recipe!=='string'||Buffer.byteLength(recipe)>MAX_GENERATED_RECIPE_BYTES)throw Error('Invalid generated recipe context');
 if(recipe.includes(GENERATED_CONTEXT_NAME))throw Error('Generated context namespace collision');
 const files=new Map();let replacements=0;
 const rewritten=recipe.split('\n').map(line=>{
  const match=/^RUN (?:test ! -e '([A-Za-z0-9_./-]+)' && test ! -L '\1' && \(set -C; )?printf '%s' '([A-Za-z0-9+/=]*)' \| base64 -d (>>?) '([A-Za-z0-9_./-]+)'(\))?( && .+)?$/.exec(line);
  if(!match)return line;
  const [,exclusive,encoded,redirect,file,close,after='']=match;
  if(file.split('/').includes('..')||!!exclusive!==!!close||(exclusive&&(exclusive!==file||redirect!=='>')))throw Error('Invalid owned embedded writer');
  const bytes=Buffer.from(encoded,'base64');if(bytes.toString('base64')!==encoded)throw Error('Invalid owned embedded bytes');
  const hash=createHash('sha256').update(bytes).digest('hex');files.set(hash,bytes);replacements++;
  const write=`cat /pw-owned-embedded/${hash} ${redirect} '${file}'`;
  return `RUN --mount=type=bind,from=${GENERATED_CONTEXT_NAME},source=${hash},target=/pw-owned-embedded/${hash},ro `+(exclusive?`test ! -e '${file}' && test ! -L '${file}' && (set -C; ${write})`:write)+after;
 }).join('\n');
 return {recipe:rewritten,files:[...files].sort(([a],[b])=>a.localeCompare(b)).map(([name,bytes])=>({name,bytes})),replacements};
}

export async function verifyGeneratedBuildContext(context){
 for(const entry of context.files){
  const name=entry.digest.slice(7);if(!/^[a-f0-9]{64}$/.test(name)||!Number.isSafeInteger(entry.bytes)||entry.bytes<0||entry.bytes>MAX_GENERATED_RECIPE_BYTES)throw Error('Invalid generated context binding');
  const handle=await fs.open(path.join(context.directory,name),constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const stat=await handle.stat();if(!stat.isFile()||stat.size!==entry.bytes)throw Error('Generated context size mismatch');const bytes=await handle.readFile();if(bytes.length!==entry.bytes||createHash('sha256').update(bytes).digest('hex')!==name)throw Error('Generated context digest mismatch');}finally{await handle.close();}
 }
}
