import {createHash} from 'node:crypto';
import {readFile,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const pending=new WeakMap();
export function ensureBrowserImage(backend){if(!pending.has(backend))pending.set(backend,build(backend).finally(()=>pending.delete(backend)));return pending.get(backend);}
export async function inspectBrowserImage(backend){return build(backend,false);}
async function build(backend,allowBuild=true){
 const cell=await readFile(new URL('../../../worlds-cells/bin/browser-cell.mjs',import.meta.url));
 const originProxy=await readFile(new URL('../../../worlds-cells/bin/browser-origin-proxy.mjs',import.meta.url));
 const upgradeProxy=await readFile(new URL('../../../worlds-core/src/core/http-upgrade-proxy.mjs',import.meta.url));
 const original=await readFile(new URL('../../images/Dockerfile.browser',import.meta.url),'utf8');
 const base=/ARG NODE_IMAGE=(\S+)/.exec(original)?.[1];if(!base?.includes('@sha256:'))throw new Error('Browser base image must be pinned');
 const dockerfile=`FROM ${base}\nRUN apk add --no-cache chromium openssl xvfb\nCOPY browser-cell.mjs browser-origin-proxy.mjs /opt/worlds/apps/cells/bin/\nCOPY http-upgrade-proxy.mjs /opt/worlds/packages/core/src/http-upgrade-proxy.mjs\nUSER node\nEXPOSE 9223\nCMD ["node","/opt/worlds/apps/cells/bin/browser-cell.mjs"]\n`;
 const digest=createHash('sha256').update(dockerfile).update(cell).update(originProxy).update(upgradeProxy).digest('hex'),tag=`worlds-browser:${digest.slice(0,24)}`;
 try{const image=JSON.parse(await backend.run(['image','inspect',tag]))[0];if(image.Config.Labels?.['dev.worlds.browser-source']!==digest)throw new Error('Browser image source mismatch');return image.Id;}catch(error){if(!/No such image|not found/i.test(error.message))throw error;}
 if(!allowBuild)throw new Error('Content-bound browser image is not installed on this worker');
 const directory=await mkdtemp(join(tmpdir(),'worlds-browser-'));
 try{await writeFile(join(directory,'Dockerfile'),dockerfile);await writeFile(join(directory,'browser-cell.mjs'),cell);await writeFile(join(directory,'browser-origin-proxy.mjs'),originProxy);await writeFile(join(directory,'http-upgrade-proxy.mjs'),upgradeProxy);await backend.run(['build','--label',`dev.worlds.browser-source=${digest}`,'-t',tag,directory],{timeout:600000});return JSON.parse(await backend.run(['image','inspect',tag]))[0].Id;}finally{await rm(directory,{recursive:true,force:true});}
}
