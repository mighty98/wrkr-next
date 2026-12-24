import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {mkdir,open,realpath,lstat,rm} from 'node:fs/promises';
import {isAbsolute,join,resolve} from 'node:path';
import {ownedByCurrentUser,privateMode} from '../host-platform.js';

/** A fresh canary proves the front broker reads this receiver's actual
 * projection bytes before any candidate monetary quote is reserved. */
export async function verifySharedCandidateProjection(directory:string,
  readProbe:(input:{probeId:string})=>Promise<unknown>):Promise<void>{
  if(typeof directory!=='string'||!isAbsolute(directory)||typeof readProbe!=='function')
    throw Error('Shared candidate projection is not configured');
  const root=await realpath(directory),info=await lstat(root);
  if(root!==resolve(directory)||!info.isDirectory()||info.isSymbolicLink()
    ||!privateMode(info)||!ownedByCurrentUser(info))
    throw Error('Shared candidate projection is not canonical and private');
  const probeId=randomUUID(),folder=join(root,`.readiness-${probeId}`),challenge=randomBytes(32);
  await mkdir(folder,{mode:0o700});
  try{
    const handle=await open(join(folder,'challenge'),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);
    try{await handle.writeFile(challenge);await handle.sync()}finally{await handle.close()}
    const expected=`sha256:${createHash('sha256').update(challenge).digest('hex')}`;
    const observed=await readProbe({probeId}) as {kind?:unknown;version?:unknown;probeId?:unknown;digest?:unknown};
    if(observed?.kind!=='WorldsCandidateProjectionReadiness'||observed.version!==1
      ||observed.probeId!==probeId||observed.digest!==expected)
      throw Error('Worlds front does not read the exact receiver candidate projection');
  }finally{await rm(folder,{recursive:true,force:true})}
}
