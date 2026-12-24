import path from 'node:path';
import {digest} from '@thewrkr/worlds-store/core/persistence';
// Parse only the bounded global-option prefix, never search arbitrary later
// arguments (e.g. `pnpm exec tool install`) for an acquisition command.
export function hasPnpmAcquisitionCommand(source){
 const tokens=source.replace(/\\\r?\n/g,' ').match(/(?:'(?:[^']*)'|"(?:\\.|[^"\\])*"|\\.|[^\s;&|])+|[;&|]+/g)??[];
 const valueOptions=new Set(['--filter','--filter-prod','-F','--dir','-C','--prefix','--workspace-concurrency','--network-concurrency','--child-concurrency','--reporter','--store-dir','--cache-dir','--registry','--config','--use-node-version']);
 for(let at=0;at<tokens.length;at++)if(tokens[at]==='pnpm'){
  for(let i=at+1;i<tokens.length;i++){
   const token=tokens[i];if(/^[;&|]+$/.test(token))break;
   if(['install','fetch','add','i'].includes(token))return true;
   if(valueOptions.has(token)){if(!tokens[i+1]||/^[;&|]+$/.test(tokens[i+1]))break;i++;continue;}
   if(/^--[A-Za-z][A-Za-z0-9_.-]*(?:=.*)?$/.test(token)||/^-[A-Za-z]+$/.test(token))continue;
   break;
  }
 }
 return false;
}
/** Cache only package-manager registry metadata. Installed dependencies and
 * compiler/native artifacts stay in the image. The caller supplies an already
 * isolated, ownership-checked BuildKit worker namespace. */
export async function isolatePnpmMetadataCache(recipe,{backend,namespace,signal}){
 if(recipe.includes('<<')||/^#\s*escape\s*=\s*`/mi.test(recipe))return {recipe};
 if(![...recipe.matchAll(/^RUN\s+(?:[^\n]*\\\r?\n)*[^\n]*(?:\n|$)/gm)].some(match=>hasPnpmAcquisitionCommand(match[0])))return {recipe};
 const stages=new Map(),bases=new Map(),changes=[];let current={home:null,root:false,xdg:null},position=0,result='';
 for(const match of recipe.matchAll(/^[A-Za-z]+\s+(?:[^\n]*\\\r?\n)*[^\n]*(?:\n|$)/gm)){
  const original=match[0],flat=original.replace(/\\\r?\n/g,' '),instruction=/^([A-Za-z]+)\s+/.exec(flat)[1].toUpperCase();let rewritten=original;
  if(instruction==='FROM'){
   const parsed=/^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(flat);if(!parsed)continue;const reference=parsed[1];
   if(stages.has(reference.toLowerCase()))current={...stages.get(reference.toLowerCase())};else{
    if(!bases.has(reference)){let state={root:false,home:null,xdg:null};if(/@sha256:[a-f0-9]{64}$/.test(reference))try{const info=JSON.parse(await backend.run(['image','inspect',reference],{signal}))[0]?.Config;state.root=['','root','0','0:0','root:root'].includes(info?.User??'');if(state.root){const env=Object.fromEntries((info?.Env??[]).map(value=>{const at=value.indexOf('=');return [value.slice(0,at),value.slice(at+1)];}));state.home=env.HOME??(await backend.run(['run','--rm','--network','none','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','64m','--pids-limit','16','--entrypoint','sh',reference,'-c','printf "%s" "$HOME"'],{signal,timeout:10000})).trim();state.xdg=env.XDG_CACHE_HOME??null;}}catch(error){if(signal?.aborted)throw error;}bases.set(reference,state);}current={...bases.get(reference)};
   }
   if(parsed[2])stages.set(parsed[2].toLowerCase(),current);
  }else if(instruction==='USER'){current.root=/^USER\s+(?:root|0)(?::(?:root|0))?\s*$/.test(flat.trim());if(!current.root)current.home=null;}
  else if(instruction==='ENV'){if(/^ENV\s+(?:HOME|XDG_CACHE_HOME)\s+/.test(flat)){current.home=null;current.xdg=null;current.root=false;}const home=/\bHOME=(?:"([^"$]+)"|'([^'$]+)'|([^\s"'$]+))/.exec(flat),xdg=/\bXDG_CACHE_HOME=(?:"([^"$]+)"|'([^'$]+)'|([^\s"'$]+))/.exec(flat);if(home)current.home=home[1]??home[2]??home[3];else if(/\bHOME=/.test(flat))current.root=false;if(xdg)current.xdg=xdg[1]??xdg[2]??xdg[3];else if(/\bXDG_CACHE_HOME=/.test(flat))current.root=false;}
  else if(instruction==='RUN'&&current.root&&hasPnpmAcquisitionCommand(flat)&&!flat.includes('<<')&&!/\bcache-dir\b|XDG_CACHE_HOME=|HOME=/.test(flat)){
   const base=current.xdg??(current.home?path.posix.join(current.home,'.cache'):null),target=base&&path.posix.join(base,'pnpm');
   if(target&&/^\/[A-Za-z0-9_./-]+$/.test(target)&&!original.includes(`target=${target}`)&&!original.includes(`dst=${target}`)){
    const id='worlds-pnpm-metadata-'+digest({namespace,target}).slice(7,39);rewritten=original.replace(/^RUN\s+/,`RUN --mount=type=cache,id=${id},target=${target},sharing=locked `);changes.push({target,id,originalInstructionDigest:digest(original),adaptedInstructionDigest:digest(rewritten)});
   }
  }
  result+=recipe.slice(position,match.index)+rewritten;position=match.index+original.length;
 }
 result+=recipe.slice(position);
 return {recipe:result,...(changes.length?{policy:{kind:'PnpmMetadataBuildCachePolicy',version:1,scope:'owned-build-worker',originalRecipeDigest:digest(recipe),adaptedRecipeDigest:digest(result),mounts:changes}}:{})};
}
