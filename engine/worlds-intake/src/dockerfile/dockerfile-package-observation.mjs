import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {compileRepositoryDiscovery} from '@thewrkr/worlds-intake/repository/repository-discovery';

const sha=value=>`sha256:${createHash('sha256').update(value).digest('hex')}`;
const option=value=>/^(?:-[A-Za-z][A-Za-z0-9-]*|--[A-Za-z][A-Za-z0-9-]*(?:=[^\s]+)?)$/.test(value);
const split=value=>value.trim().match(/(?:"[^"]*"|'[^']*'|[^\s])+/g)??[];
function runInstructions(source) {
  const lines=source.split(/\r?\n/), out=[];
  for(let index=0;index<lines.length;index+=1) {
    if(!/^\s*RUN\s+/i.test(lines[index]))continue;
    const start=index, raw=[lines[index]];
    while(/\\\s*$/.test(raw.at(-1))&&index+1<lines.length) { index+=1; raw.push(lines[index]); }
    const first=raw.shift().replace(/^\s*RUN\s+/i,'');
    const command=[first,...raw].map(line=>line.replace(/\\\s*$/,'').trim()).join(' ');
    out.push({command,startLine:start+1,endLine:index+1});
  }
  return out;
}
function packageSpecs(tokens) { return tokens.filter(value=>!option(value)); }
function packageClass(manager, operation, specs, command) {
  if(/\$\{|\$[A-Za-z_]/.test(command)||specs.some(value=>/\$\{|\$[A-Za-z_]/.test(value))) return {status:'dynamic-package-specification', requirement:'owned-acquisition-receipt-required'};
  if(operation==='update') return {status:'mutable-index', requirement:'owned-acquisition-receipt-required'};
  if(operation==='upgrade') return {status:'mutable-upgrade', requirement:'owned-acquisition-refused'};
  if(operation==='ci') return {status:'lockfile-constrained', requirement:'exact-lockfile-evidence-required'};
  if(operation==='install' && manager==='pnpm' && /--frozen-lockfile(?:\s|$)/.test(command)) return {status:'lockfile-constrained', requirement:'exact-lockfile-evidence-required'};
  if(!specs.length) return {status:'unresolved-package-set', requirement:'owned-acquisition-receipt-required'};
  const exact=manager==='apt'||manager==='apt-get'||manager==='apk' ? specs.every(value=>/^[^=\s]+=[^=\s]+$/.test(value)) : manager==='yum' ? specs.every(value=>/^[A-Za-z0-9_.+:-]+-[0-9][A-Za-z0-9_.+:-]*-[A-Za-z0-9_.+:-]+$/.test(value)) : manager==='npm'||manager==='pnpm' ? specs.every(value=>/^(?:@[^/\s]+\/)?[^@\s]+@[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(value)) : false;
  return exact ? {status:'exact-version-specifications', requirement:'owned-artifact-digest-receipt-required'} : {status:'unversioned-package-specifications', requirement:'owned-acquisition-receipt-required'};
}
function acquisitions(source, sourceDigest) {
  const records=[];
  for(const run of runInstructions(source)) {
    for(const segment of run.command.split(/(?:&&|;)/).map(value=>value.trim()).filter(Boolean)) {
      const match=/(?:^|\s)(apt-get|apt|apk|yum|npm|pnpm)\s+(.+)$/i.exec(segment); if(!match)continue;
      const manager=match[1].toLowerCase(), tokens=split(match[2]); if(!tokens.length)continue;
      const verb=tokens.shift()?.toLowerCase();
      const operation=(manager==='apt'||manager==='apt-get'||manager==='apk'||manager==='yum') ? (verb==='update'||verb==='upgrade'?verb:verb==='install'||verb==='add'?'install':'other') : (verb==='ci'?'ci':verb==='install'||verb==='add'?'install':'other');
      if(operation==='other')continue;
      const specs=packageSpecs(tokens).map(value=>value.replace(/^['"]|['"]$/g,'')).filter(Boolean);
      const classification=packageClass(manager,operation,specs,segment);
      records.push({manager,operation,packages:specs,sourceRange:{startLine:run.startLine,endLine:run.endLine},sourceDigest,commandDigest:sha(segment),...classification});
    }
  }
  return records;
}
/** Inspect committed Dockerfile package-acquisition declarations without
 * contacting a registry, package manager, daemon, or source process. */
export function observeDockerfilePackageAcquisition({repository,commit,dockerfile}={}) {
  if(typeof repository!=='string'||!path.isAbsolute(repository)||typeof commit!=='string'||!/^[a-f0-9]{40,64}$/i.test(commit)||typeof dockerfile!=='string'||!dockerfile||dockerfile.startsWith('/')||dockerfile.split('/').includes('..')||!/(^|\/)Dockerfile[^/]*$/i.test(dockerfile))throw refusal('INVALID_DOCKERFILE_PACKAGE_OBSERVATION','Absolute repository, full commit, and committed Dockerfile path required');
  const discovery=compileRepositoryDiscovery({repository,commit}), evidence=discovery.evidence.find(item=>item.path===dockerfile);
  if(!evidence?.digest)throw refusal('DOCKERFILE_NOT_DISCOVERED','Dockerfile is not exact pinned discovery evidence');
  let source;try{source=execFileSync('git',['-C',repository,'show',`${discovery.source.commit}:${dockerfile}`],{encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:1024*1024});}catch{throw refusal('DOCKERFILE_UNREADABLE','Dockerfile cannot be read from pinned Git source');}
  if(sha(source)!==evidence.digest)throw refusal('DOCKERFILE_EVIDENCE_DRIFT','Committed Dockerfile bytes differ from discovery evidence');
  const entries=acquisitions(source,evidence.digest), blocked=entries.filter(entry=>entry.requirement==='owned-acquisition-refused');
  const body={kind:'WorldsDockerfilePackageAcquisitionObservation',version:1,status:blocked.length?'refused-mutable-acquisition':'acquisition-receipt-required',source:discovery.source,discoveryDigest:discovery.capsule?.discoveryDigest??digest(discovery),dockerfile:{path:dockerfile,digest:evidence.digest},policy:{network:false,registryLookup:false,daemonLookup:false,packageInstallation:false,execution:'not-authorized'},acquisitions:entries};
  return Object.freeze({...body,digest:digest(body)});
}
function refusal(code,message){return Object.assign(new Error(message),{name:'DockerfilePackageObservationRefusal',code});}
