import {createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds-contracts/assurance-json';
import {startupPremiseLimitations,persistentStartupPremiseLimitations,verifyStartupPremise} from '@thewrkr/worlds-contracts/startup-premise';
const fail=()=>{throw Error('Owned startup configuration unavailable or changed');};
function configuration(row,expected,created){
 if(!row||typeof row.Id!=='string'||!/^[a-f0-9]{64}$/u.test(row.Id)||row.Name!==`/${expected.name}`||row.Image!==expected.image||row.Config?.Labels?.['dev.worlds.assurance-service']!==expected.sessionId||row.Config.Labels['dev.worlds.revision']!==expected.revision||!row.State||created&&(row.State.Running!==false||row.State.Status!=='created')||!created&&row.State.Running!==true)fail();
 const string=value=>typeof value==='string'&&!value.includes('\0')&&Buffer.byteLength(value)<=65536;
 const strings=(value,max)=>Array.isArray(value)&&value.length<=max&&value.every(string);
 if(!string(row.Path)||!strings(row.Args,256)||!(row.Config.Env===null||strings(row.Config.Env,1024))||!string(row.Config.User)||!string(row.Config.WorkingDir)||!Array.isArray(row.Mounts)||row.Mounts.length>64||!row.HostConfig||typeof row.HostConfig!=='object'||Array.isArray(row.HostConfig)||![row.Config.Entrypoint,row.Config.Cmd].every(value=>value===null||strings(value,256)))fail();
 // Preserve environment/argument order and duplicate keys. Mount ordering is
 // engine presentation only; sort the full rows without dropping any fields.
 const config={Path:row.Path,Args:row.Args,Env:row.Config.Env,User:row.Config.User,WorkingDir:row.Config.WorkingDir,Entrypoint:row.Config.Entrypoint,Cmd:row.Config.Cmd,Mounts:[...row.Mounts].sort((a,b)=>Buffer.compare(Buffer.from(canonicalAssuranceJson(a)),Buffer.from(canonicalAssuranceJson(b)))),HostConfig:row.HostConfig};
 if(!Object.hasOwn(row.HostConfig,'OomKillDisable')||![false,true,null].includes(row.HostConfig.OomKillDisable))fail();
 const canonical=canonicalAssuranceJson(config);if(Buffer.byteLength(canonical)>512*1024)fail();return {full:canonical,oomKillDisable:row.HostConfig.OomKillDisable,oomDefaultEquivalent:row.HostConfig.OomKillDisable===null?canonicalAssuranceJson({...config,HostConfig:{...row.HostConfig,OomKillDisable:false}}):null,context:canonicalAssuranceJson({Path:row.Path,Args:row.Args,Env:row.Config.Env,User:row.Config.User,WorkingDir:row.Config.WorkingDir,Entrypoint:row.Config.Entrypoint,Cmd:row.Config.Cmd})};
}
/** Opaque configuration commitments. An owned encrypted key reference permits
 * stable source-authority comparisons; absent authority remains session-only. */
export function createStartupPremiseObserver(expected,authority){
 if(!expected||typeof expected.name!=='string'||expected.name!==`pw-service-${expected.sessionId}`)fail();
 if(authority&&(!(authority.key instanceof Uint8Array)||authority.key.length!==32||typeof authority.close!=='function'))fail();
 const key=authority?Buffer.from(authority.key):randomBytes(32),keyId=randomUUID();let first,firstOomKillDisable,readyObservation=null,contextCommitment,containerId,checked=false,closed=false;
 const mac=(value,domain='configuration')=>createHmac('sha256',key).update('worlds:startup-premise:v1\0'+domain+'\0').update(canonicalAssuranceJson({...(!authority?{sessionId:expected.sessionId}:{scopeDigest:authority.scopeDigest}),image:expected.image,revision:expected.revision,capsuleDigest:expected.capsuleDigest})).update('\0').update(value).digest();
 const inspect=async(backend,signal,created)=>{if(closed||typeof backend?.run!=='function')fail();let raw,rows;try{raw=await backend.run(['inspect',expected.name],{signal,timeout:10000,maxBuffer:1024*1024});if(typeof raw!=='string'||Buffer.byteLength(raw)>1024*1024)fail();rows=JSON.parse(raw);}catch{fail();}if(!Array.isArray(rows)||rows.length!==1)fail();const row=rows[0],observed=configuration(row,expected,created),value=mac(observed.full);if(!first)contextCommitment=mac(observed.context,'image-entry-environment').toString('hex');if(first){if(row.Id!==containerId)fail();let transition='exact';if(!timingSafeEqual(first,value)){
 // Moby defaults nil to false at create, then clears this unsupported kernel
 // option at start. Admit only that observed false->null representation change.
 // Every other byte remains bound; true and missing values never normalize.
 if(created||firstOomKillDisable!==false||observed.oomKillDisable!==null||!timingSafeEqual(first,mac(observed.oomDefaultEquivalent)))fail();transition='docker-oom-kill-default-v1';
 }if(!created)readyObservation={configurationCommitment:value.toString('hex'),transition};}else{first=value;firstOomKillDisable=observed.oomKillDisable;containerId=row.Id;}return row;};
 const receipt=after=>{if(!checked)fail();const body={kind:'WorldsStartupPremiseReceipt',version:3,scope:'created-container-configuration-v1',sessionId:expected.sessionId,containerId,image:expected.image,revision:expected.revision,capsuleDigest:expected.capsuleDigest,configuration:authority?{algorithm:'hmac-sha256',scope:'source-authority',keyRef:authority.reference,scopeDigest:authority.scopeDigest,commitment:first.toString('hex'),contextScope:'image-entry-environment-v1',contextCommitment,separatelyBound:['hostConfig','mounts']}:{algorithm:'hmac-sha256',scope:'session-only',keyId,commitment:first.toString('hex')},checks:{sameCreatedConfigurationBeforeStart:true,sameConfigurationAfterReady:after},readyObservation:after?readyObservation:null,nativeEffectsComplete:false,limitations:[...(authority?persistentStartupPremiseLimitations:startupPremiseLimitations)]};return verifyStartupPremise({...body,digest:assuranceDigest(body)},expected);};
 return Object.freeze({async beforeStart(backend,signal){if(first)fail();await inspect(backend,signal,true);await inspect(backend,signal,true);checked=true;return receipt(false);},async afterReady(backend,signal){if(!checked)fail();await inspect(backend,signal,false);return receipt(true);},close(){if(!closed){closed=true;key.fill(0);authority?.close();first?.fill(0);}}});
}
