import {createHash} from 'node:crypto';
import {validatePythonAttributeResolution} from '../../../worlds-contracts/src/python-attribute-resolution.mjs';
import {extractPythonObservationFrame} from '@thewrkr/worlds-worker/python/python-observation-frame';
/** Validate transport and pinned source before retaining observational evidence. */
export async function admitPythonAttributeObservation(logs,entrypointDigest,readSource,{requireLifecycle=false}={}){
 const frame=extractPythonObservationFrame(logs,'WORLDS_ATTRIBUTES=');
 const observation=validatePythonAttributeResolution(JSON.parse(frame.frame),entrypointDigest);
 if(requireLifecycle&&observation.version<2)throw Error('Python attribute lifecycle capability is missing');
 const sourceDigests=new Map();let sourceBytes=0;
 for(const event of observation.events){
  if(!sourceDigests.has(event.site.path)){
   if(sourceDigests.size>=64)throw Error('Python attribute source file budget exceeded');
   const bytes=await readSource(event.site.path);if(!Buffer.isBuffer(bytes)||bytes.length>1048576||(sourceBytes+=bytes.length)>16777216)throw Error('Python attribute source byte budget exceeded');
   sourceDigests.set(event.site.path,'sha256:'+createHash('sha256').update(bytes).digest('hex'));
  }
  if(sourceDigests.get(event.site.path)!==event.site.fileDigest)throw Error('Python attribute observation source differs from pinned revision');
 }
 return {observation,logs:frame.logs};
}
