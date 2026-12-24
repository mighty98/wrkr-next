import {runDockerCapacityObserver} from '@thewrkr/worlds-worker/container/docker-capacity-observer';
import {readFileSync} from 'node:fs';
import {attestedLocalGuestDocker} from '@thewrkr/worlds-worker/container/attested-local-guest-docker';

function memoryCounters(text){
  const values={};
  for(const name of ['MemTotal','MemAvailable']){
    const matches=[...text.matchAll(new RegExp('^'+name+':\\s+(\\d+) kB\\s*$','gm'))];
    if(matches.length!==1)throw Error('Docker host memory counters unavailable');
    values[name]=Number(matches[0][1])*1024;
  }
  if(!Object.values(values).every(n=>Number.isSafeInteger(n)&&n>=0)||values.MemAvailable>values.MemTotal)throw Error('Docker host memory counters are invalid');
  return values;
}

export async function observeDockerMemoryCapacity(options={}) {
  options={...options};
  // An attested Firecracker guest owns its Docker socket and kernel. Reading
  // that kernel directly avoids starting a probe container just to read
  // /proc/meminfo while a cold Docker daemon is unpacking a shared tool image.
  // A remote or ordinary Docker context still uses the isolated observer.
  if(attestedLocalGuestDocker(options.backend)){
    options.signal?.throwIfAborted();
    const info=JSON.parse(await options.backend.run(['info','--format','{{json .}}'],{signal:options.signal,timeout:30000}));
    if(info.ID!==options.expectedEngineId||info.OSType!=='linux'||!Number.isSafeInteger(info.MemTotal)||info.MemTotal<=0||!Number.isSafeInteger(info.NCPU)||info.NCPU<1)throw Error('Local guest Docker capacity identity unavailable');
    const values=memoryCounters(readFileSync('/proc/meminfo','utf8'));
    if(values.MemTotal!==info.MemTotal||!attestedLocalGuestDocker(options.backend))throw Error('Local guest memory differs from Docker engine capacity');
    return Object.freeze({kind:'DockerMemoryCapacityObservation',version:1,engineId:options.expectedEngineId,engineMemoryBytes:info.MemTotal,engineCpus:info.NCPU,totalBytes:values.MemTotal,availableBytes:values.MemAvailable,scope:'Attested local Firecracker guest kernel and Docker engine memory point observation; not reserved capacity',cleanupVerified:true,observedAt:new Date().toISOString()});
  }
  const {output,...probe}=await runDockerCapacityObserver({...options,kind:'memory'});
  const values=memoryCounters(output);
  if(!Object.values(values).every(n=>Number.isSafeInteger(n)&&n>=0)||values.MemTotal!==probe.engineMemoryBytes||values.MemAvailable>values.MemTotal)throw Error('Docker host memory counters differ from engine capacity');
  return Object.freeze({kind:'DockerMemoryCapacityObservation',version:1,engineId:options.expectedEngineId,...probe,totalBytes:values.MemTotal,availableBytes:values.MemAvailable,scope:'Docker daemon-host memory point observation; not reserved capacity; nested cgroup ceilings unknown'});
}
