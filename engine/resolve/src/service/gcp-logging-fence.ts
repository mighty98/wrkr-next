import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const name = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9-]{0,62}$/u.test(value);
const tail = (value: unknown): string => typeof value === 'string' ? value.split('/').at(-1) ?? '' : '';
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('GCP logging fence: provider response is malformed');
  return value as Record<string, unknown>;
};
const rows = (value: unknown): Record<string, unknown>[] => {
  if (!Array.isArray(value)) throw Error('GCP logging fence: provider inventory is incomplete');
  return value.map(record);
};
const digest = (value: unknown): string => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

export interface GcpLoggingFenceReceipt {
  projectId: string; network: string; subnet: string; zone: string;
  observedAtMs: number; evidenceDigest: string; chargeableLoggingDisabled: true;
}
export interface GcpLoggingRiskReceipt {
  projectId: string; network: string; subnet: string; zone: string;
  observedAtMs: number; evidenceDigest: string;
  chargeableLoggingDisabled: false; operatorLoggingRisk: true;
}

/** Observes the exact project/network immediately before a quote. A failed or
 * inaccessible inventory is an unknown cost, never evidence of zero spend. */
export async function readGcloudLoggingFence(input: {projectId:string;network:string;subnet:string;zone:string}, gcloud='gcloud'):Promise<GcpLoggingFenceReceipt> {
  return readLoggingInventory(input,gcloud,false) as Promise<GcpLoggingFenceReceipt>;
}

/** Preserve the project's default audit/log sink and explicitly carry its
 * chargeable variance as operator risk. Network log producers remain fenced. */
export async function readGcloudLoggingRiskInventory(input: {projectId:string;network:string;subnet:string;zone:string}, gcloud='gcloud'):Promise<GcpLoggingRiskReceipt> {
  return readLoggingInventory(input,gcloud,true) as Promise<GcpLoggingRiskReceipt>;
}

async function readLoggingInventory(input: {projectId:string;network:string;subnet:string;zone:string},gcloud:string,retainDefault:boolean):Promise<GcpLoggingFenceReceipt|GcpLoggingRiskReceipt>{
  if (![input.projectId,input.network,input.subnet,input.zone].every(name) || !input.zone.includes('-'))
    throw Error('GCP logging fence: exact project/network/subnet/zone is invalid');
  const region=input.zone.slice(0,input.zone.lastIndexOf('-'));
  const read=async(args:string[]):Promise<unknown>=>{
    const {stdout}=await run(gcloud,['--quiet',...args,'--format=json'],{timeout:30_000,maxBuffer:1024*1024});
    return JSON.parse(stdout);
  };
  const project=`--project=${input.projectId}`;
  const [projectInfo,sinks,network,subnet,effective,firewalls,routers,mirrors]=await Promise.all([
    read(['projects','describe',input.projectId]),
    read(['logging','sinks','list',project]),
    read(['compute','networks','describe',input.network,project]),
    read(['compute','networks','subnets','describe',input.subnet,`--region=${region}`,project]),
    read(['network-management','vpc-flow-logs-configs','show-effective-flow-logs-configs','--location=global',
      `--resource=projects/${input.projectId}/regions/${region}/subnetworks/${input.subnet}`,project]),
    read(['compute','firewall-rules','list',project]),
    read(['compute','routers','list',project]),
    read(['compute','packet-mirrorings','list',project]),
  ]);
  const p=record(projectInfo),net=record(network),sub=record(subnet),sinkRows=rows(sinks),flowRows=rows(effective),firewallRows=rows(firewalls),routerRows=rows(routers),mirrorRows=rows(mirrors);
  if(p.projectId!==input.projectId||p.lifecycleState!=='ACTIVE'||p.parent!==undefined)
    throw Error('GCP logging fence: project identity or inherited sink scope is unknown');
  if(sinkRows.length!==2||sinkRows.filter(s=>s.name==='_Required'&&s.disabled!==true).length!==1
    ||sinkRows.filter(s=>s.name==='_Default'&&(retainDefault?s.disabled!==true:s.disabled===true)).length!==1
    ||sinkRows.some(s=>!['_Required','_Default'].includes(String(s.name))))
    throw Error('GCP logging fence: project log sink state differs from the selected operator policy');
  if(net.name!==input.network||net.firewallPolicy!==undefined
    ||sub.name!==input.subnet||tail(sub.region)!==region||tail(sub.network)!==input.network
    ||sub.enableFlowLogs===true||(sub.logConfig&&record(sub.logConfig).enable===true)
    ||flowRows.some(row=>row.state!=='DISABLED'))
    throw Error('GCP logging fence: subnet or inherited VPC Flow Logs are enabled');
  if(firewallRows.some(rule=>tail(rule.network)===input.network&&rule.logConfig&&record(rule.logConfig).enable===true))
    throw Error('GCP logging fence: firewall logging is enabled on the host network');
  if(routerRows.some(router=>tail(router.network)===input.network&&Array.isArray(router.nats)
    &&router.nats.some((nat:unknown)=>record(nat).logConfig&&record(record(nat).logConfig).enable===true)))
    throw Error('GCP logging fence: Cloud NAT logging is enabled on the host network');
  if(mirrorRows.some(mirror=>mirror.enable!=='FALSE'&&tail(record(mirror.network).url)===input.network))
    throw Error('GCP logging fence: packet mirroring is enabled on the host network');
  const observedAtMs=Date.now();
  const common={projectId:input.projectId,network:input.network,subnet:input.subnet,zone:input.zone,observedAtMs,
    evidenceDigest:digest({policy:retainDefault?'operator-funded-default-logging':'disabled-default-logging',project:p.projectId,sinks:sinkRows,network:net,subnet:sub,effective:flowRows,firewalls:firewallRows,routers:routerRows,mirrors:mirrorRows})};
  return retainDefault?{...common,chargeableLoggingDisabled:false,operatorLoggingRisk:true}:{...common,chargeableLoggingDisabled:true};
}
