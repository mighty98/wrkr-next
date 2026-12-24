import {runDockerCapacityObserver} from '@thewrkr/worlds-worker/container/docker-capacity-observer';
import {lstatSync,realpathSync,statfsSync,statSync} from 'node:fs';
import path from 'node:path';
import {attestedLocalGuestDocker} from '@thewrkr/worlds-worker/container/attested-local-guest-docker';

// This is an operator capability. The fixed probe reads filesystem counters
// only; it neither walks nor reads Docker data.
export async function observeDockerStorageCapacity(options={}) {
  options={...options};
  if(attestedLocalGuestDocker(options.backend)){
    options.signal?.throwIfAborted();
    const info=JSON.parse(await options.backend.run(['info','--format','{{json .}}'],{signal:options.signal,timeout:30000}));
    const root=info.DockerRootDir;
    if(info.ID!==options.expectedEngineId||info.OSType!=='linux'||typeof root!=='string'||!path.posix.isAbsolute(root)||root==='/'||path.posix.normalize(root)!==root||!lstatSync(root).isDirectory()||realpathSync(root)!==root)throw Error('Local guest Docker data-root identity unavailable');
    const fs=statfsSync(root),device=statSync(root).dev;
    const totalBytes=fs.bsize*fs.blocks,freeBytes=fs.bsize*fs.bfree,availableBytes=fs.bsize*fs.bavail;
    if(![fs.bsize,fs.blocks,fs.bfree,fs.bavail,fs.files,fs.ffree,device,totalBytes,freeBytes,availableBytes].every(n=>Number.isSafeInteger(n)&&n>=0)||fs.bsize===0||fs.blocks===0||fs.bavail>fs.bfree||fs.bfree>fs.blocks||fs.ffree>fs.files||!attestedLocalGuestDocker(options.backend))throw Error('Local guest Docker filesystem counters are invalid');
    return Object.freeze({kind:'DockerStorageCapacityObservation',version:1,engineId:options.expectedEngineId,filesystemId:device.toString(16),totalBytes,freeBytes,availableBytes,totalInodes:fs.files,freeInodes:fs.ffree,observedAt:new Date().toISOString(),cleanupVerified:true,scope:'Attested local Firecracker guest Docker data-root filesystem; point observation, not reserved capacity'});
  }
  const {output,...probe}=await runDockerCapacityObserver({...options,kind:'storage'});
  const match=/^(\d+) (\d+) (\d+) (\d+) (\d+) (\d+) ([a-fA-F0-9]+)$/.exec(output.trim());
  if(!match)throw Error('Invalid Docker filesystem counters');
  const [blockSize,totalBlocks,freeBlocks,availableBlocks,totalInodes,freeInodes]=match.slice(1,7).map(Number);
  const totalBytes=blockSize*totalBlocks,freeBytes=blockSize*freeBlocks,availableBytes=blockSize*availableBlocks;
  if(![blockSize,totalBlocks,freeBlocks,availableBlocks,totalInodes,freeInodes,totalBytes,freeBytes,availableBytes].every(n=>Number.isSafeInteger(n)&&n>=0)||blockSize===0||totalBlocks===0||availableBlocks>freeBlocks||freeBlocks>totalBlocks||freeInodes>totalInodes)throw Error('Docker filesystem counters are inconsistent or exceed exact numeric bounds');
  return Object.freeze({kind:'DockerStorageCapacityObservation',version:1,engineId:options.expectedEngineId,...probe,filesystemId:match[7],totalBytes,freeBytes,availableBytes,totalInodes,freeInodes,scope:'Docker data-root filesystem; point observation, not reserved capacity'});
}
