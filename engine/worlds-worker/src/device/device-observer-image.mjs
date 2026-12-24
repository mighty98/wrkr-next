import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const inFlight=new WeakMap();
const imageDigest=/^sha256:[a-f0-9]{64}$/u;

/** An observer image made only from the wrkr source, never the target image. */
export function ensureDeviceObserverImage(backend){
 if(!inFlight.has(backend))inFlight.set(backend,ensure(backend).finally(()=>inFlight.delete(backend)));
 return inFlight.get(backend);
}

export async function inspectDeviceObserverImage(backend){
 const dockerfile=await readFile(join(root,'Dockerfile.device-observer'));
 const sourceDigest='sha256:'+createHash('sha256').update(dockerfile).digest('hex');
 const tag=`worlds-device-observer:${sourceDigest.slice(7,31)}`;
 const inspect=async()=>{
  const info=JSON.parse(await backend.run(['image','inspect',tag]))[0];
  if(!imageDigest.test(info?.Id??'')||info.Config?.Labels?.['dev.worlds.device-observer-source']!==sourceDigest)
   throw new Error('Device observer image identity differs from the wrkr source');
  return info.Id;
 };
 return inspect();
}

async function ensure(backend){
 try{return await inspectDeviceObserverImage(backend);}
 catch(error){if(!/No such image|not found/iu.test(error.message))throw error;}
 const dockerfile=await readFile(join(root,'Dockerfile.device-observer'));
 const sourceDigest='sha256:'+createHash('sha256').update(dockerfile).digest('hex');
 const tag=`worlds-device-observer:${sourceDigest.slice(7,31)}`;
 const directory=await mkdtemp(join(tmpdir(),'worlds-device-observer-'));
 try{
  await writeFile(join(directory,'Dockerfile'),dockerfile);
  await backend.run(['build','--label',`dev.worlds.device-observer-source=${sourceDigest}`,'-t',tag,directory],{timeout:240000});
  return inspectDeviceObserverImage(backend);
 }finally{await rm(directory,{recursive:true,force:true});}
}
