import {compilePythonDependencyProfileRecipe} from '@thewrkr/worlds-worker/python/python-dependency-profile';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {assuranceDigest} from '@thewrkr/worlds-core/assurance/assurance-intent';
const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
/** Build-time discovery only. Product execution stays in the closed-network
 * runtime. Recovery always returns a distinct, explicitly evidenced profile. */
export async function derivePythonDependencyCompatibilityProfile({source,backend,image,imageConfig,output,runtimeId,allowNetwork=false,signal,maxCandidates=6,maxBytes=16*1024*1024}={}){
  if(!allowNetwork)return null;
  const failure=/ImportError: cannot import name ['"]([A-Za-z_][A-Za-z0-9_]*)['"] from ['"]([A-Za-z_][A-Za-z0-9_.]*)['"]/.exec(output?.logs??'');
  if(output?.exitCode===0||!failure)return null;
  if(!/^sha256:[a-f0-9]{64}$/.test(image??'')||!Number.isInteger(maxCandidates)||maxCandidates<1||maxCandidates>16||!Number.isInteger(maxBytes)||maxBytes<1024||maxBytes>64*1024*1024)throw new Error('Invalid dependency recovery bounds');
  const cwd=imageConfig?.WorkingDir||'/app';
  const importer=[...(output.logs??'').matchAll(/File "([^"]+\.py)", line \d+/g)].map(match=>match[1]).filter(file=>file.startsWith(cwd+'/')).at(-1);
  if(!importer)return null;const importerPath=path.posix.relative(cwd,importer);
  if(importerPath.split('/').some(part=>!part||part==='..'||part==='.')||importerPath.includes('\0'))return null;
  const bytes=execFileSync('git',['-C',source.repository,'show',`${source.revision}:${importerPath}`],{maxBuffer:1024*1024,stdio:['ignore','pipe','pipe']});
    const manifest=typeof runtimeId==='string'&&runtimeId.startsWith('python:')?runtimeId.slice(7):null;
    if(!manifest||manifest.startsWith('/')||manifest.split('/').some(part=>!part||part==='..'||part==='.')||manifest.includes('\\'))throw new Error('Recovery requires the admitted Python project owner');
    const projectDirectory=path.posix.dirname(manifest)==='.'?'':path.posix.dirname(manifest);
    const manifests=['setup.py','setup.cfg','pyproject.toml','requirements.txt','uv.lock','poetry.lock','Pipfile.lock'];const sourceManifests=[];
    for(const name of manifests){const file=projectDirectory?projectDirectory+'/'+name:name;try{const content=execFileSync('git',['-C',source.repository,'show',`${source.revision}:${file}`],{maxBuffer:1024*1024,stdio:['ignore','pipe','pipe']});sourceManifests.push({path:file,digest:sha(content)});}catch{}}
    if(sourceManifests.some(item=>/\.lock$/.test(item.path)))throw new Error('Compatibility recovery cannot override a committed dependency lock');
  const script=await fs.readFile(new URL('./python-dependency-recovery.py',import.meta.url),'utf8');
  const name=`pw-assurance-dependency-${randomUUID()}`,lease=await createAssuranceContainerLease({backend,source,name,ttlMs:600000});
  try{
    await backend.run(['create',...lease.createArguments,'--name',name,'--network','bridge','--memory','384m','--memory-swap','384m','--cpus','0.5','--pids-limit','64','--cap-drop','ALL','--security-opt','no-new-privileges','--entrypoint','python3',image,'-I','-S','-c','import time;time.sleep(600)'],{signal});
    await backend.run(['start',name],{signal});
    const plan=JSON.parse(await backend.run(['exec',name,'python3','-I','-S','-c',script,'plan',JSON.stringify({absoluteImporter:importer,absoluteProject:path.posix.join(cwd,projectDirectory),projectDirectory,importerPath,importerDigest:sha(bytes).slice(7),module:failure[2],symbol:failure[1],maxCandidates,maxBytes})],{signal,timeout:240000,maxBuffer:1024*1024}));
    await backend.run(['network','disconnect','bridge',name],{signal});
    const networks=JSON.parse(await backend.run(['inspect','--format','{{json .NetworkSettings.Networks}}',name],{signal}));
    if(Object.keys(networks).length)throw new Error('Dependency API probe network was not disconnected');
    const result=JSON.parse(await backend.run(['exec',name,'python3','-I','-c',script,'probe'],{signal,timeout:240000,maxBuffer:1024*1024}));
    const profile=result.profile?{...result.profile,sourceManifests,origin:{revision:source.revision,image,outputDigest:assuranceDigest(output)},workerDigest:sha(script)}:null;
    const evidence={kind:'PythonDependencyCompatibilitySearch',version:1,source:{revision:source.revision,importerPath,importerDigest:sha(bytes)},plan,...result,profile:profile?{...profile,digest:assuranceDigest(profile)}:null};
    const directory=path.join(source.cacheDirectory,'python-dependency-profiles',assuranceDigest({tenantId:source.tenantId??null,repositoryId:source.repositoryId??source.repository}).slice(7));await fs.mkdir(directory,{recursive:true,mode:0o700});const file=path.join(directory,assuranceDigest(evidence).slice(7)+'.json');await fs.writeFile(file,JSON.stringify(evidence,null,2),{mode:0o600,flag:'wx'}).catch(error=>{if(error.code!=='EEXIST')throw error;});
    return {profile:evidence.profile,evidence:{...evidence,digest:assuranceDigest(evidence)},file};
  }finally{await lease.close();}
}

export async function findRetainedPythonDependencyCompatibilityProfile({source,output,imageConfig}={}) {
  const failure=/ImportError: cannot import name ['"]([A-Za-z_][A-Za-z0-9_]*)['"] from ['"]([A-Za-z_][A-Za-z0-9_.]*)['"]/.exec(output?.logs??'');
  if(!failure)return null;
  let policy;try{policy=JSON.parse(Buffer.from(imageConfig?.Labels?.['dev.worlds.python-runtime-policy-base64']??'','base64').toString());}catch{return null;}
  const directory=path.join(source.cacheDirectory,'python-dependency-profiles',assuranceDigest({tenantId:source.tenantId??null,repositoryId:source.repositoryId??source.repository}).slice(7));let files;try{files=(await fs.readdir(directory)).filter(file=>/^[a-f0-9]{64}\.json$/.test(file)).sort().slice(-64);}catch(error){if(error.code==='ENOENT')return null;throw error;}
  for(const file of files){try{const evidence=JSON.parse(await fs.readFile(path.join(directory,file),'utf8'));if(assuranceDigest(evidence).slice(7)+'.json'!==file)continue;const profile=evidence.profile;if(profile?.module!==failure[2]||profile?.symbol!==failure[1])continue;compilePythonDependencyProfileRecipe({profile,repository:source.repository,revision:source.revision,pythonVersion:policy.selectedVersion,projectDirectory:policy.policy?.source?.projectDirectory??''});return {profile,evidence:{kind:'ReusedPythonDependencyCompatibilityProfile',version:1,profileDigest:profile.digest,searchEvidenceDigest:assuranceDigest(evidence)},file:path.join(directory,file)};}catch{}}
  return null;
}
