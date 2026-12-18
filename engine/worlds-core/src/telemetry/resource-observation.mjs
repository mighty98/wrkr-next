import {identifier} from '@thewrkr/worlds-store/core/persistence';

export function distribution(samples) {
  if (!Array.isArray(samples) || samples.some(x=>!Number.isFinite(x)||x<0)) throw new Error('Invalid measurement samples');
  if (!samples.length) return {count:0,min:null,max:null,p50:null,p95:null,mean:null};
  const sorted=samples.toSorted((a,b)=>a-b), at=p=>sorted[Math.max(0,Math.ceil(p*sorted.length)-1)];
  return {count:sorted.length,min:sorted[0],max:sorted.at(-1),p50:at(.5),p95:at(.95),mean:samples.reduce((a,b)=>a+b,0)/samples.length};
}

const units={B:1,kB:1e3,KB:1e3,MB:1e6,GB:1e9,TB:1e12,KiB:1024,MiB:1024**2,GiB:1024**3,TiB:1024**4};
export function dockerBytes(value){
  const match=typeof value==='string'&&value.trim().match(/^(\d+(?:\.\d+)?)\s*(B|kB|KB|MB|GB|TB|KiB|MiB|GiB|TiB)$/);
  if(!match)throw new Error('Unavailable or invalid Docker byte metric');
  const result=Number(match[1])*units[match[2]];if(!Number.isFinite(result)||result>Number.MAX_SAFE_INTEGER)throw new Error('Docker byte metric out of range');
  return result;
}
function pair(value){const parts=typeof value==='string'?value.split('/'):[];if(parts.length!==2)throw new Error('Invalid Docker metric pair');return parts.map(dockerBytes);}
export function parseDockerStats(row){
  const [memoryBytes,memoryLimitBytes]=pair(row.MemUsage),[blockReadBytes,blockWrittenBytes]=pair(row.BlockIO),[networkReceivedBytes,networkSentBytes]=pair(row.NetIO);
  if(typeof row.CPUPerc!=='string'||!/^\d+(?:\.\d+)?%$/.test(row.CPUPerc)||typeof row.PIDs!=='string'||!/^\d+$/.test(row.PIDs))throw new Error('Unavailable Docker CPU/PID metric');
  return {memoryBytes,memoryLimitBytes,cpuPercent:Number(row.CPUPerc.slice(0,-1)),pids:Number(row.PIDs),blockReadBytes,blockWrittenBytes,networkReceivedBytes,networkSentBytes};
}

/** Read-only, stack-independent observation of exact owned containers, including helpers. */
export class ResourceObserver {
  constructor({backend,engineId}){if(!backend||typeof engineId!=='string'||!engineId)throw new Error('Backend and expected engine identity required');this.backend=backend;this.engineId=engineId;}
  async sample(worldId){
    identifier(worldId);
    const started=performance.now();
    if((await this.backend.identity()).id!==this.engineId)throw new Error('Resource observation engine mismatch');
    const inventory=await this.backend.inventory(worldId),containers=[],gaps=[];
    // Batch one daemon stats interval for all owned running IDs. Never pass an empty list.
    const inspected=[];
    for(const id of inventory.containers){
      try{
        const before=await this.backend.inspect(id);
        if(before.Config.Labels?.['dev.worlds.world']!==worldId)throw new Error('Container ownership mismatch');
        inspected.push(before);
      }catch{gaps.push({containerId:id,code:'container-inspection-unavailable-or-unowned'});}
    }
    const running=inspected.filter(c=>c.State.Running),stats=new Map();
    if(running.length){
      try{
        const raw=await this.backend.run(['stats','--no-stream','--no-trunc','--format','{{json .}}',...running.map(c=>c.Id)]);
        const allowed=new Set(running.map(c=>c.Id));
        for(const line of raw.trim().split('\n').filter(Boolean)){
          const row=JSON.parse(line);
          if(!allowed.has(row.ID)||stats.has(row.ID))throw new Error('Stats container identity mismatch');
          stats.set(row.ID,parseDockerStats(row));
        }
        if(stats.size!==running.length)throw new Error('Missing container statistics');
      }catch{stats.clear();gaps.push({code:'batch-statistics-incomplete'});}
    }
    for(const before of inspected){
      const base={id:before.Id,name:before.Name,configuredMemoryBytes:before.HostConfig.Memory??null,configuredNanoCpus:before.HostConfig.NanoCpus??null,configuredPidsLimit:before.HostConfig.PidsLimit??null,running:before.State.Running,oomKilled:before.State.OOMKilled,restartCount:before.RestartCount};
      if(!before.State.Running){containers.push({...base,metrics:null});continue;}
      try{
        if(!stats.has(before.Id))throw new Error('Missing metrics');
        const after=await this.backend.inspect(before.Id);
        if(after.Id!==before.Id||after.Config.Labels?.['dev.worlds.world']!==worldId||after.RestartCount!==before.RestartCount||after.State.StartedAt!==before.State.StartedAt||!after.State.Running)throw new Error('Container changed during observation');
        containers.push({...base,metrics:stats.get(before.Id)});
      }catch{gaps.push({containerId:before.Id,code:'container-metric-unavailable-or-changed'});}
    }
    const after=await this.backend.inventory(worldId);
    if(JSON.stringify([...inventory.containers].sort())!==JSON.stringify([...after.containers].sort()))gaps.push({code:'world-membership-changed-during-observation'});
    if((await this.backend.identity()).id!==this.engineId)throw new Error('Resource observation engine changed');
    return {worldId,engineId:this.engineId,observedAt:new Date().toISOString(),durationMs:performance.now()-started,complete:gaps.length===0,containers,gaps,
      scope:'Batched daemon-side rounded Docker statistics, including owned helpers; sampled resident usage is not cgroup peak or whole-host memory. CPU may exceed 100% across cores; I/O counters are cumulative. Observation duration is reported.'};
  }
}
