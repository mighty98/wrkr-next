import {createHash} from 'node:crypto';

// Runs only in the wrkr's fixed helper image. The application is stopped
// before either pass, so this observes stable bytes rather than a live SQLite
// WAL. Reject special files and symlinks instead of silently omitting state.
const copyProgram = String.raw`
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const source='/pw-source',target='/pw-target',limit=512*1024*1024;
let bytes=0,files=0;const entries=[];
function fileHash(file){const hash=crypto.createHash('sha256'),fd=fs.openSync(file,'r'),buf=Buffer.allocUnsafe(65536);try{for(;;){const n=fs.readSync(fd,buf,0,buf.length,null);if(!n)break;hash.update(buf.subarray(0,n));}}finally{fs.closeSync(fd)}return hash.digest('hex')}
function metadata(file,stat){fs.chownSync(file,stat.uid,stat.gid);fs.chmodSync(file,stat.mode&0o7777);fs.utimesSync(file,stat.atime,stat.mtime);const actual=fs.lstatSync(file);if(actual.uid!==stat.uid||actual.gid!==stat.gid||(actual.mode&0o7777)!==(stat.mode&0o7777))throw Error('state ownership or mode copy mismatch')}
function visit(relative){const current=path.join(source,relative),stat=fs.lstatSync(current),destination=path.join(target,relative);if(stat.isDirectory()){if(relative)fs.mkdirSync(destination,{recursive:true});for(const name of fs.readdirSync(current).sort()){if(name==='.'||name==='..')throw Error('invalid state name');visit(path.join(relative,name))}metadata(destination,stat);entries.push([relative,'directory',stat.uid,stat.gid,stat.mode&0o7777]);return}if(!stat.isFile())throw Error('state has a non-regular entry');if(++files>65536||(bytes+=stat.size)>limit)throw Error('state exceeds checkpoint bound');fs.mkdirSync(path.dirname(destination),{recursive:true});fs.copyFileSync(current,destination);metadata(destination,stat);const before=fileHash(current),after=fileHash(destination);if(before!==after)throw Error('state copy mismatch');entries.push([relative,stat.size,stat.uid,stat.gid,stat.mode&0o7777,before])}
if(!['snapshot','restore'].includes(process.argv[1]))throw Error('invalid state copy mode');
for(const name of fs.readdirSync(target))fs.rmSync(path.join(target,name),{recursive:true,force:true});
visit('');
const manifestDigest='sha256:'+crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
process.stdout.write(JSON.stringify({kind:'WorldsStoppedServiceStateCopy',version:1,files,bytes,manifestDigest}));`;

export async function checkpointOwnedServiceVolume({backend,id,stateVolume,checkpointVolume,helperImage,signal,removeOwned}){
  const sourceDigest=`sha256:${createHash('sha256').update(copyProgram).digest('hex')}`;
  async function copy(mode,from,to){
    const name=`pw-${id}-state-copy-${mode}`;
    try{
      await backend.run(['create','--name',name,'--network','none','--label',`dev.worlds.assurance-service=${id}`,'--cap-drop','ALL','--cap-add','CHOWN','--cap-add','DAC_OVERRIDE','--cap-add','FOWNER','--security-opt','no-new-privileges','--read-only','--memory','128m','--memory-swap','128m','--cpus','0.5','--pids-limit','32','--mount',`type=volume,src=${from},dst=/pw-source,readonly`,'--mount',`type=volume,src=${to},dst=/pw-target`,'--entrypoint','node',helperImage,'-e',copyProgram,mode],{signal,timeout:10000});
      const output=await backend.run(['start','--attach',name],{signal,timeout:120000,maxBuffer:4096});
      const receipt=JSON.parse(output);
      if(receipt.kind!=='WorldsStoppedServiceStateCopy'||receipt.version!==1||!Number.isSafeInteger(receipt.files)||!Number.isSafeInteger(receipt.bytes)||!/^sha256:[a-f0-9]{64}$/.test(receipt.manifestDigest))throw Error('Invalid owned state copy receipt');
      return receipt;
    }finally{await removeOwned(backend,'container',name,id);}
  }
  const checkpoint=await copy('snapshot',stateVolume,checkpointVolume);
  if(!checkpoint.files||!checkpoint.bytes)throw Error('The owned state directory contained no durable application data');
  const restored=await copy('restore',checkpointVolume,stateVolume);
  if(restored.manifestDigest!==checkpoint.manifestDigest||restored.files!==checkpoint.files||restored.bytes!==checkpoint.bytes)throw Error('Owned state restore differs from stopped checkpoint');
  return Object.freeze({kind:'WorldsServiceStateCheckpoint',version:1,sourceDigest,checkpoint,restored,restoration:'copy-from-private-checkpoint-volume'});
}
