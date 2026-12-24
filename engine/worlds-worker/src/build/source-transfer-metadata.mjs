import {syncDirectoryAsync} from '@thewrkr/worlds-core/core/host-platform';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {readJson} from '@thewrkr/worlds-store/core/persistence';

/** Git owns bytes, modes and symlink targets, not checkout mtimes. BuildKit's
 * local transfer may skip changed same-size files whose archive mtimes match.
 * Reserve distinct, filesystem-verified transfer metadata without modifying
 * source bytes. Layer content checksums can still reuse unchanged inputs. */
export async function refreshSourceTransferMetadata({roots,cacheDirectory,signal}) {
  const directory=path.join(cacheDirectory,'source-transfer-clock');
  await fs.mkdir(directory,{recursive:true,mode:0o700});
  const readReservations=async()=>{
    const entries=await fs.readdir(directory,{withFileTypes:true}),values=[];
    for(const entry of entries){const match=/^reservation-([0-9]{10})\.json$/.exec(entry.name);if(!match)continue;if(!entry.isFile())throw Error('Invalid source transfer reservation');values.push(Number(match[1]));}
    return values.sort((a,b)=>a-b);
  };
  // Legacy pre-release clocks are read only as an additional high-water mark;
  // immutable reservations require no stale-PID takeover or mutable lock file.
  const prior=readJson(path.join(directory,'clock.json'));
  if(prior!==null&&prior!==undefined&&(!Number.isSafeInteger(prior.seconds)||prior.seconds<0))throw Error('Invalid source transfer clock');
  let seconds;const deadline=performance.now()+10000;
  while(seconds===undefined){
    signal?.throwIfAborted();const reservations=await readReservations();
    const candidate=Math.max(Math.floor(Date.now()/1000),(reservations.at(-1)??-2)+2,(prior?.seconds??-1)+1);
    if(!Number.isSafeInteger(candidate)||candidate>=2147483646)throw Error('Source transfer timestamp range exhausted');
    const file=path.join(directory,`reservation-${String(candidate).padStart(10,'0')}.json`);let handle;
    try{handle=await fs.open(file,'wx',0o600);}catch(error){if(error.code!=='EEXIST')throw error;if(performance.now()>=deadline)throw Error('Source transfer reservation remained contended');await delay(5,undefined,{signal});continue;}
    try{await handle.writeFile(JSON.stringify({version:2,start:candidate,end:candidate+1}));await handle.sync();}finally{await handle.close();}
    await syncDirectoryAsync(directory);
    const after=await readReservations();
    // A delayed contender may create a name pruned after an earlier scan. It
    // cannot use that old interval while a newer immutable marker exists.
    if(after.at(-1)!==candidate){if(performance.now()>=deadline)throw Error('Source transfer reservation remained contended');continue;}
    seconds=candidate;
    for(const old of after.slice(0,-64))await fs.rm(path.join(directory,`reservation-${String(old).padStart(10,'0')}.json`),{force:true});
  }
  let files=0,symlinks=0,directories=0;const visited=new Set();
  const walk=async directory=>{
    signal?.throwIfAborted();const resolved=await fs.realpath(directory);if(visited.has(resolved))return;visited.add(resolved);directories++;
    for(const entry of await fs.readdir(directory,{withFileTypes:true})){
      signal?.throwIfAborted();const file=path.join(directory,entry.name),before=await fs.lstat(file);
      if(before.isDirectory()){await walk(file);continue;}
      if(!before.isFile()&&!before.isSymbolicLink())throw Error('Unsupported source transfer entry');
      const timestamp=seconds+(before.mtimeMs===seconds*1000?1:0);
      if(before.isSymbolicLink()){await fs.lutimes(file,before.atime,timestamp);symlinks++;}else{await fs.utimes(file,before.atime,timestamp);files++;}
      const after=await fs.lstat(file);
      if(after.mtimeMs!==timestamp*1000||after.mode!==before.mode||after.size!==before.size||after.ino!==before.ino)throw Error('Filesystem cannot preserve source transfer metadata contract');
    }
  };
  for(const root of roots)await walk(root);
  return {kind:'SourceTransferMetadata',version:1,policy:'unique-worker-mtime-exact-source-bytes-and-modes',reservation:'atomic-immutable-high-water-v2',timestampSeconds:[seconds,seconds+1],files,symlinks,directories};
}
