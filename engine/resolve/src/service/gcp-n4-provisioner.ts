import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import type { GcpPlannedHostShape, GcpSharedHostBudget } from './gcp-shared-host-budget.js';
import type { GcpPinnedShape } from './gcp-physical-bounds.js';
import { readGcloudPhysicalInstance, requirePrivateSerialMetadata, type GcpResourceIdentity } from './gcp-resource-fence.js';
import { readWorldsHostCap } from './gcp-operator-bounds.js';
import type { PhysicalCostBoundsProvider } from './physical-cost-bridge.js';

const run=promisify(execFile);
type Scope=Parameters<PhysicalCostBoundsProvider>[0];
const fail=(reason:string):never=>{throw Error(`GCP N4 provisioner: ${reason}`)};
const name=(value:unknown):value is string=>typeof value==='string'&&/^[a-z][a-z0-9-]{0,62}$/.test(value);
export interface GcpN4ProvisioningConfig {version:1;controlProjectId:string;shape:GcpPlannedHostShape;image:string;imageId:string;network:string;subnet:string;networkTag:string;firewallRule:string;pinFile:string}
export interface GcpN4CloudControl {
  describeInstance(config:GcpN4ProvisioningConfig):Promise<string|null>;
  createInstance(config:GcpN4ProvisioningConfig, terminationAtMs:number):Promise<void>;
  readInstance:(pinned:GcpPlannedHostShape&{instanceId:string})=>Promise<Awaited<ReturnType<typeof readGcloudPhysicalInstance>>>;
  verifyPrecreate(config:GcpN4ProvisioningConfig):Promise<void>;
  verifyLive(config:GcpN4ProvisioningConfig,pinned:GcpPlannedHostShape&{instanceId:string}):Promise<void>;
  startWatchdog():Promise<void>;
}
export function requireGcpN4Config(value:unknown):GcpN4ProvisioningConfig{
  if(!value||typeof value!=='object'||Array.isArray(value))return fail('operator config is missing');
  const config=value as GcpN4ProvisioningConfig,shape=config.shape;
  if(config.version!==1||!shape||!name(config.controlProjectId)||!name(shape.projectId)
    ||config.controlProjectId===shape.projectId||!name(shape.zone)||!name(shape.name)||shape.diskName!==shape.name
    ||shape.machineType!=='n4-standard-2'||shape.vcpuCount!==2||shape.diskType!=='hyperdisk-balanced'||shape.diskSizeGiB!==120
    ||shape.provisionedIops!==3000||shape.provisionedThroughputMb!==140||shape.maxRunDurationSeconds!==5400
    ||typeof config.image!=='string'||!/^projects\/[a-z][a-z0-9-]+\/global\/images\/[a-z][a-z0-9-]+$/.test(config.image)
    ||typeof config.imageId!=='string'||!/^\d+$/.test(config.imageId)
    ||!name(config.network)||!name(config.subnet)||!name(config.networkTag)||!name(config.firewallRule)
    ||typeof config.pinFile!=='string'||!config.pinFile.startsWith('/'))fail('reviewed N4 shape, separate control/guest projects, immutable image ID, network policy, or private pin path differs');
  return config;
}
export async function loadOperatorGcpN4Config(path:string):Promise<GcpN4ProvisioningConfig & {fenceDirectory:string;fundingFile:string;tariffsFile:string}>{
  if(typeof path!=='string'||!path.startsWith('/'))fail('operator provisioner config path must be absolute');
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const stat=await handle.stat();
    if(!stat.isFile()||stat.size>1024*1024||(stat.mode&0o077)!==0||typeof process.getuid==='function'&&stat.uid!==process.getuid())fail('operator provisioner config is not private');
    const raw:unknown=JSON.parse(await handle.readFile({encoding:'utf8'}));
    const config=requireGcpN4Config(raw),paths=raw as Record<string,unknown>;
    const {fenceDirectory,fundingFile,tariffsFile}=paths;
    if(typeof fenceDirectory!=='string'||!fenceDirectory.startsWith('/')||typeof fundingFile!=='string'||!fundingFile.startsWith('/')||typeof tariffsFile!=='string'||!tariffsFile.startsWith('/'))fail('operator provisioner funding paths are missing');
    return {...config,fenceDirectory:fenceDirectory as string,fundingFile:fundingFile as string,tariffsFile:tariffsFile as string};
  }finally{await handle.close()}
}
/** Uses an existing reviewed VPC/subnet. It never creates network resources,
 * snapshots, images, or another disk. No shell interpolation is involved. */
export function createGcloudN4Control(gcloud='gcloud',systemctl='systemctl'):GcpN4CloudControl{
  const call=async(args:string[],timeout=60_000)=>run(gcloud,['--quiet',...args],{timeout,maxBuffer:1024*1024});
  const json=async(args:string[]):Promise<Record<string,unknown>>=>{
    const {stdout}=await call([...args,'--format=json']);
    const value:unknown=JSON.parse(stdout);
    if(!value||typeof value!=='object'||Array.isArray(value))return fail('provider resource is malformed');
    return value as Record<string,unknown>;
  };
  const tail=(value:unknown)=>typeof value==='string'?value.split('/').at(-1):undefined;
  const verifyNetwork=async(config:GcpN4ProvisioningConfig,instance?:Record<string,unknown>)=>{
    const {shape}=config;
    const subnet=await json(['compute','networks','subnets','describe',config.subnet,`--project=${shape.projectId}`,`--region=${shape.zone.slice(0,shape.zone.lastIndexOf('-'))}`]);
    if(subnet.name!==config.subnet||tail(subnet.network)!==config.network)fail('provider subnet differs from reviewed network');
    const {stdout}=await call(['compute','firewall-rules','list',`--project=${shape.projectId}`,'--format=json']);
    const rules:unknown=JSON.parse(stdout);
    if(!Array.isArray(rules))fail('provider firewall inventory is malformed');
    let reviewed=false;
    for(const item of rules as unknown[]){
      if(!item||typeof item!=='object')fail('provider firewall rule is malformed');
      const rule=item as Record<string,unknown>;
      if(tail(rule.network)!==config.network||rule.disabled===true||rule.direction!=='INGRESS')continue;
      const tags=Array.isArray(rule.targetTags)?rule.targetTags:[];
      if(tags.length&&!tags.includes(config.networkTag))continue;
      const safe=rule.name===config.firewallRule&&tags.length===1&&tags[0]===config.networkTag
        &&JSON.stringify(rule.sourceRanges)==='["35.235.240.0/20"]'
        &&JSON.stringify(rule.allowed)==='[{"IPProtocol":"tcp","ports":["22"]}]';
      if(!safe)fail('effective ingress firewall scope is broader than reviewed IAP SSH rule');
      reviewed=true;
    }
    if(!reviewed)fail('reviewed IAP SSH firewall rule is missing');
    if(instance){
      const nic=Array.isArray(instance.networkInterfaces)?instance.networkInterfaces:[];
      const item=nic[0] as Record<string,unknown>|undefined;
      if(nic.length!==1||!item||tail(item.network)!==config.network||tail(item.subnetwork)!==config.subnet
        ||Array.isArray(item.accessConfigs)&&item.accessConfigs.length>0
        ||!Array.isArray((instance.tags as Record<string,unknown>|undefined)?.items)
        ||JSON.stringify((instance.tags as Record<string,unknown>).items)!==JSON.stringify([config.networkTag]))fail('live VM network, tag, or public address differs');
    }
  };
  return {
    async verifyPrecreate(config){
      const image=/^projects\/([^/]+)\/global\/images\/([^/]+)$/.exec(config.image);
      if(!image)return fail('exact image identity is malformed');
      const described=await json(['compute','images','describe',image[2]!,`--project=${image[1]}`]);
      if(described.name!==image[2]||String(described.id)!==config.imageId||described.status!=='READY')fail('reviewed boot image numeric identity is unavailable');
      await verifyNetwork(config);
    },
    async verifyLive(config,pinned){
      const {shape}=config;
      const [instance,disk]=await Promise.all([
        json(['compute','instances','describe',shape.name,`--project=${shape.projectId}`,`--zone=${shape.zone}`]),
        json(['compute','disks','describe',shape.diskName,`--project=${shape.projectId}`,`--zone=${shape.zone}`]),
      ]);
      if(String(instance.id)!==pinned.instanceId||String(disk.sourceImageId)!==config.imageId||tail(disk.sourceImage)!==config.image.split('/').at(-1))fail('boot disk was built from a different immutable image');
      requirePrivateSerialMetadata(instance);
      if(instance.serviceAccounts!==undefined&&(!Array.isArray(instance.serviceAccounts)||instance.serviceAccounts.length!==0))fail('live VM has an unexpected service account');
      await verifyNetwork(config,instance);
    },
    async describeInstance(config){
      const {shape}=config;
      const {stdout}=await call(['compute','instances','list',`--project=${shape.projectId}`,`--zones=${shape.zone}`,`--filter=name=${shape.name}`,'--format=json']);
      const rows:unknown=JSON.parse(stdout);
      if(!Array.isArray(rows))return fail('provider instance list is malformed');
      const matches=(rows as unknown[]).filter((row:unknown)=>row&&typeof row==='object'&&(row as Record<string,unknown>).name===shape.name);
      if(matches.length>1)fail('provider returned duplicate VM name');
      if(!matches.length)return null;
      const {stdout:exact}=await call(['compute','instances','describe',shape.name,`--project=${shape.projectId}`,`--zone=${shape.zone}`,'--format=json']);
      const vm:unknown=JSON.parse(exact);
      if(!vm||typeof vm!=='object'||Array.isArray(vm)||!/^\d+$/.test(String((vm as Record<string,unknown>).id))||(vm as Record<string,unknown>).id!==undefined&&String((matches[0] as Record<string,unknown>).id)!==String((vm as Record<string,unknown>).id))fail('provider VM identity changed during observation');
      return String((vm as Record<string,unknown>).id);
    },
    async createInstance(config,terminationAtMs){
      const {shape}=config;
      const image=/^projects\/([^/]+)\/global\/images\/([^/]+)$/.exec(config.image);
      if(!image)return fail('exact image identity is malformed');
      if(!Number.isSafeInteger(terminationAtMs)||terminationAtMs-Date.now()<shape.maxRunDurationSeconds*1000+30_000)
        return fail('funded absolute termination is too near to create the host');
      await call(['compute','instances','create',shape.name,`--project=${shape.projectId}`,`--zone=${shape.zone}`,
        `--machine-type=${shape.machineType}`,`--network=${config.network}`,`--subnet=${config.subnet}`,`--tags=${config.networkTag}`,'--no-address',
        `--image=${image[2]}`,`--image-project=${image[1]}`,`--boot-disk-type=${shape.diskType}`,`--boot-disk-size=${shape.diskSizeGiB}`,
        `--boot-disk-provisioned-iops=${shape.provisionedIops}`,`--boot-disk-provisioned-throughput=${shape.provisionedThroughputMb}`,
        '--enable-nested-virtualization',`--termination-time=${new Date(terminationAtMs).toISOString()}`,
        '--instance-termination-action=DELETE','--no-restart-on-failure','--no-service-account','--no-scopes',
        '--metadata=serial-port-logging-enable=false,serial-port-enable=false',
        '--labels=purpose=worlds-n4-host,owner=resolve-operator'],120_000);
    },
    readInstance:pinned=>readGcloudPhysicalInstance(pinned,gcloud),
    // systemd Requires= starts the separate watchdog service before this
    // unprivileged provisioner. Direct invocation only accepts an active one.
    async startWatchdog(){await run(systemctl,['is-active','--quiet','gcp-resource-watchdog.service'],{timeout:20_000,maxBuffer:1024*1024})},
  };
}
async function publishPin(file:string,pin:GcpPlannedHostShape&{instanceId:string}):Promise<void>{
  const body=JSON.stringify({version:1,pinned:pin});
  try{
    const handle=await open(file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    try{await handle.writeFile(body);await handle.sync()}finally{await handle.close()}
  }catch(error){
    if(!(error&&typeof error==='object'&&'code' in error&&error.code==='EEXIST'))throw error;
    const previous={version:1,pinned:await readPublishedGcpN4Pin(file)};
    if(previous.version!==1||JSON.stringify(previous.pinned)!==JSON.stringify(pin))fail('immutable published VM pin was rebound');
  }
}
export async function readPublishedGcpN4Pin(file:string):Promise<GcpPlannedHostShape&{instanceId:string}>{
  if(typeof file!=='string'||!file.startsWith('/'))fail('published pin path must be absolute');
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const stat=await handle.stat();
    if(!stat.isFile()||stat.size>8192||(stat.mode&0o077)!==0||typeof process.getuid==='function'&&stat.uid!==process.getuid())fail('published VM pin is not a private regular file');
    const value:unknown=JSON.parse(await handle.readFile({encoding:'utf8'}));
    if(!value||typeof value!=='object'||Array.isArray(value)||(value as {version?:unknown}).version!==1)fail('published VM pin is malformed');
    const pinned=(value as {pinned?:unknown}).pinned;
    if(!pinned||typeof pinned!=='object'||Array.isArray(pinned)||!/^\d+$/.test(String((pinned as {instanceId?:unknown}).instanceId)))fail('published VM pin has no numeric identity');
    return pinned as GcpPinnedShape&GcpPlannedHostShape;
  }finally{await handle.close()}
}
export async function inspectGcpN4Host(input:{config:GcpN4ProvisioningConfig;budget:GcpSharedHostBudget;cloud:GcpN4CloudControl;readHostCap?:(scope:Scope)=>Promise<unknown>;scope?:Scope}):Promise<{hostId:string;instanceId:string;watchdogHeartbeatAtMs:number;placement?:ReturnType<typeof readWorldsHostCap>}>{
  const config=requireGcpN4Config(input.config),shape=config.shape;
  const plan=input.budget.plannedStatus(shape);
  if(!plan||plan.state!=='converted')return fail('exact host has no converted funding plan');
  const pin=await readPublishedGcpN4Pin(config.pinFile);
  if(Object.entries(shape).some(([key,value])=>(pin as unknown as Record<string,unknown>)[key]!==value))return fail('published VM pin differs from funded plan');
  const observedId=await input.cloud.describeInstance(config);
  if(observedId!==pin.instanceId)return fail('live VM differs from immutable published identity');
  await input.cloud.verifyLive(config,pin);
  const vm=await input.cloud.readInstance(pin);
  const disk=vm.disks[0];
  if(!disk)return fail('live VM has no pinned disk');
  const identity:GcpResourceIdentity={projectId:shape.projectId,zone:shape.zone,name:shape.name,instanceId:pin.instanceId,diskName:disk.name,diskId:disk.id};
  const admitted=input.budget.requireHostAdmission(identity,vm.createdAtMs);
  let placement;
  if(input.scope){
    if(!input.readHostCap)return fail('authenticated Worlds placement reader is unavailable');
    placement=readWorldsHostCap(await input.readHostCap(input.scope),input.scope);
  }
  return {hostId:admitted.host.hostId,instanceId:pin.instanceId,watchdogHeartbeatAtMs:admitted.heartbeatAtMs,...(placement?{placement}:{})};
}
/** Provisioner runs only on the separate operator control host. A failed
 * provider call never releases the host budget; recovery observes by name. */
export async function ensureGcpN4Host(input:{config:GcpN4ProvisioningConfig;budget:GcpSharedHostBudget;cloud:GcpN4CloudControl;readHostCap?:(scope:Scope)=>Promise<unknown>;scope?:Scope;now?:number}):Promise<{hostId:string;instanceId:string;watchdogHeartbeatAtMs:number;placement?:ReturnType<typeof readWorldsHostCap>}>{
  const config=requireGcpN4Config(input.config),shape=config.shape,now=input.now??Date.now();
  await input.cloud.startWatchdog();
  let planned=input.budget.plannedStatus(shape);
  if(!planned){
    const existing=await input.cloud.describeInstance(config);
    if(existing)fail('unfunded VM already exists under planned name');
    await input.budget.planPinnedHost(shape,now);
    planned=input.budget.plannedStatus(shape);
  }
  if(!planned||planned.state==='released')return fail('funded host plan is unavailable');
  let instanceId=await input.cloud.describeInstance(config);
  if(planned.state==='held'&&!planned.creationAttempted){
    if(instanceId)fail('VM appeared before funded creation attempt');
    await input.cloud.verifyPrecreate(config);
    const terminationAtMs=planned.receipt.reservedAtMs+(shape.maxRunDurationSeconds+300)*1000-30_000;
    if(!Number.isSafeInteger(terminationAtMs)||terminationAtMs-now<shape.maxRunDurationSeconds*1000+30_000)
      fail('funded absolute termination is too near to create the host');
    input.budget.markCreationAttempt(shape,now);
    try{await input.cloud.createInstance(config,terminationAtMs)}catch{/* Ambiguous create stays funded. Observe exact name below. */}
    instanceId=await input.cloud.describeInstance(config);
  }
  if(!instanceId)return fail('VM create outcome is uncertain; funded liability remains held');
  const pinned={...shape,instanceId};
  const vm=await input.cloud.readInstance(pinned);
  const host=await input.budget.enrollPinnedHost({pinned,readInstance:async()=>vm,now});
  await input.cloud.verifyLive(config,pinned);
  await publishPin(config.pinFile,pinned);
  const disk=vm.disks[0];
  if(!disk)return fail('created VM has no exact boot disk');
  const identity:GcpResourceIdentity={projectId:shape.projectId,zone:shape.zone,name:shape.name,instanceId,diskName:disk.name,diskId:disk.id};
  let admission;
  for(let attempt=0;attempt<10;attempt++){
    try{admission=input.budget.requireHostAdmission(identity,vm.createdAtMs);break}catch(error){if(attempt===9)throw error;await new Promise(resolve=>setTimeout(resolve,1000))}
  }
  if(!admission)return fail('independent watchdog has no fresh exact-resource observation');
  let placement;
  if(input.scope){
    if(!input.readHostCap)return fail('authenticated Worlds placement reader is unavailable');
    placement=readWorldsHostCap(await input.readHostCap(input.scope),input.scope);
  }
  return {hostId:host.hostId,instanceId,watchdogHeartbeatAtMs:admission.heartbeatAtMs,...(placement?{placement}:{})};
}
