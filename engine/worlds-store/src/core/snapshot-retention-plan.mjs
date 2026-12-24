import fs from 'node:fs';
import path from 'node:path';
import {digest,digestFile} from '@thewrkr/worlds-store/core/persistence';
import {contentDigest} from '@thewrkr/worlds-core/state/state';
/** Read-only proposal. No deletion or space release occurs here. */
export async function planSnapshotRetention({runtime,pins,maxHashBytes=1024**3,maxReferenceBytes=64*1024**2}){
 for(const n of [maxHashBytes,maxReferenceBytes])if(!Number.isSafeInteger(n)||n<1)throw new Error('Invalid retention scan bound');
 const root=fs.realpathSync(runtime.directory),snapshotRoot=path.join(root,'snapshots');
 const references=()=>({runtime:runtime.state,pins:pins.status(),storage:runtime.snapshotStorage?.status()??null});
 const initial=structuredClone(references()),referenceStateDigest=contentDigest(initial),sources=[],textDigests=new Map();let scanned=0,referenceBytes=0,hashBytes=0;
 const regular=(file,directory=false)=>{const s=fs.lstatSync(file);if(s.isSymbolicLink()||!(directory?s.isDirectory():s.isFile()))throw new Error('Retention inventory contains non-regular entry');return s;};
 const identity=s=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs];
 const walk=(location,depth=0)=>{if(depth>32)throw new Error('Retention reference depth exceeded');regular(location,true);for(const name of fs.readdirSync(location).sort()){if(++scanned>100000)throw new Error('Retention reference entry bound exceeded');const file=path.join(location,name),s=fs.lstatSync(file);if(s.isSymbolicLink())throw new Error('Retention reference symlink refused');if(s.isDirectory())walk(file,depth+1);else{regular(file);referenceBytes+=s.size;if(referenceBytes>maxReferenceBytes)throw new Error('Retention reference bytes exceeded');const bytes=fs.readFileSync(file);if(contentDigest(identity(s))!==contentDigest(identity(regular(file))))throw new Error('Retention reference changed');const relative=path.relative(root,file);sources.push({path:relative,digest:digest(bytes),bytes:bytes.length});for(const hash of new Set(bytes.toString('utf8').match(/sha256:[a-f0-9]{64}/g)??[])){const locations=textDigests.get(hash)??[];locations.push(relative);textDigests.set(hash,locations);}}}};
 // These are coordinator-owned provenance/control stores. Pins are interpreted by
 // journal state so released tombstones do not themselves remain active references.
 for(const name of ['builds','services','models','resolutions','reruns']){const file=path.join(root,name);if(fs.existsSync(file))walk(file);}
 const entries=[];if(fs.existsSync(snapshotRoot)){regular(snapshotRoot,true);const names=fs.readdirSync(snapshotRoot).sort();if(names.length>10000)throw new Error('Retention artifact bound exceeded');for(const name of names){const directory=path.join(snapshotRoot,name);regular(directory,true);const files=[];for(const fileName of fs.readdirSync(directory).sort()){const file=path.join(directory,fileName),s=regular(file);hashBytes+=s.size;if(hashBytes>maxHashBytes)throw new Error('Retention hash byte bound exceeded');const hash=await digestFile(file);if(contentDigest(identity(s))!==contentDigest(identity(regular(file))))throw new Error('Retention artifact changed');files.push({path:path.relative(root,file),digest:hash,bytes:s.size,identity:identity(s)});}
 const reasons=[];let artifact=null;const manifestFile=files.find(f=>path.basename(f.path)==='manifest.json');if(!manifestFile)reasons.push('incomplete-checkpoint');else{if(manifestFile.bytes>1024**2)throw new Error('Retention manifest exceeds bound');const manifest=JSON.parse(fs.readFileSync(path.join(root,manifestFile.path),'utf8')),{digest:hash,...body}=manifest;if(digest(JSON.stringify(body))!==hash)throw new Error('Retention manifest digest mismatch');artifact={kind:'checkpoint',digest:hash};
 if(!/^s-[a-f0-9-]{36}$/.test(name)||manifest.id!==name||manifest.kind!=='cold-volume-checkpoint')reasons.push('unsupported-checkpoint-layout');
 if(!Array.isArray(manifest.volumes))throw new Error('Retention manifest volumes invalid');for(const volume of manifest.volumes){const file=files.find(f=>path.resolve(root,f.path)===volume.file);if(!file||file.digest!==volume.digest||file.bytes!==volume.bytes)throw new Error('Retention archive identity mismatch');}
 if(files.length!==manifest.volumes.length+1)reasons.push('additional-files-require-review');const source=initial.runtime.worlds[manifest.worldId];if(!source||source.status!=='destroyed'||source.cleanup?.verified!==true)reasons.push('source-cleanup-not-verified');
 for(const w of Object.values(initial.runtime.worlds))if(w.checkpoint===hash)reasons.push('world-lineage:'+w.id);
 for(const pin of initial.pins.active)if(pin.input.artifact.kind==='checkpoint'&&pin.input.artifact.digest===hash)reasons.push('explicit-pin:'+pin.id);
 for(const location of textDigests.get(hash)??[])reasons.push('retained-reference:'+location);
 }
 if(Object.values(initial.runtime.creationRequests??{}).some(r=>!r.worldId))reasons.push('unbound-creation-reference-uncertain');
 if(initial.storage?.pending.some(r=>(r.storageGroup??r.id)===name))reasons.push('pending-storage-writer');
 entries.push({directory:path.relative(root,directory),artifact,files,bytes:files.reduce((n,f)=>n+f.bytes,0),eligible:reasons.length===0,reasons});}}
 if(contentDigest(references())!==referenceStateDigest)throw new Error('Retention references changed during planning');
 const sourceDigest=contentDigest(sources);sources.length=0;textDigests.clear();referenceBytes=0;scanned=0;
 for(const name of ['builds','services','models','resolutions','reruns']){const file=path.join(root,name);if(fs.existsSync(file))walk(file);}
 if(contentDigest(sources)!==sourceDigest)throw new Error('Retention reference inventory changed during planning');
 if(fs.existsSync(snapshotRoot)){
 if(contentDigest(fs.readdirSync(snapshotRoot).sort())!==contentDigest(entries.map(e=>path.basename(e.directory))))throw new Error('Retention artifact inventory changed');
 for(const e of entries){const location=path.join(root,e.directory);regular(location,true);if(contentDigest(fs.readdirSync(location).sort())!==contentDigest(e.files.map(f=>path.basename(f.path))))throw new Error('Retention artifact inventory changed');for(const f of e.files)if(contentDigest(identity(regular(path.join(root,f.path))))!==contentDigest(f.identity))throw new Error('Retention artifact changed during planning');}
 }else if(entries.length)throw new Error('Retention artifacts disappeared');
 const body={kind:'SnapshotRetentionPlan',version:1,root,referenceStateDigest,referenceSources:sources,entries,hashBytes,referenceBytes,scope:'Read-only checkpoint proposal. Considers runtime lineage, explicit active pins, pending storage writers and retained coordinator provenance references. External consumers require explicit pins. No deletion or accounting release.'};return {...body,digest:contentDigest(body)};
}
