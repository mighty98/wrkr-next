import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
export const collectorImage='otel/opentelemetry-collector-contrib@sha256:0fba96233274f6d665ac8831ad99dfe6479a9a20459f6e2719c0d20945773b46';
export async function startServiceTelemetry({backend,source,id,network,signal}) {
 const name=`pw-${id}-telemetry`;
 const configuration={receivers:{otlp:{protocols:{http:{endpoint:'0.0.0.0:4318'},grpc:{endpoint:'0.0.0.0:4317'}}}},processors:{memory_limiter:{check_interval:'1s',limit_mib:96,spike_limit_mib:16}},exporters:{file:{path:'/dev/stdout',format:'json',flush_interval:'100ms'}},service:{pipelines:{traces:{receivers:['otlp'],processors:['memory_limiter'],exporters:['file']}}}};
 await backend.run(['create','--name',name,'--network',network,'--label',`dev.worlds.assurance-service=${id}`,'--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','128m','--memory-swap','128m','--cpus','0.25','--pids-limit','128','--log-opt','max-size=4m','--log-opt','max-file=1','--env',`WORLDS_OTEL_CONFIG=${JSON.stringify(configuration)}`,collectorImage,'--config=env:WORLDS_OTEL_CONFIG'],{signal});
 await backend.run(['start',name],{signal});
 return {name,environment:{OTEL_EXPORTER_OTLP_ENDPOINT:`http://${name}:4318`,OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:`http://${name}:4318/v1/traces`,OTEL_EXPORTER_OTLP_PROTOCOL:'http/protobuf',OTEL_EXPORTER_OTLP_TRACES_PROTOCOL:'http/protobuf',OTEL_BSP_SCHEDULE_DELAY:'100',OTEL_RESOURCE_ATTRIBUTES:`qa.repository.id=${source.repositoryId},vcs.ref.head.revision=${source.revision}`}};
}
export async function collectServiceTelemetry({backend,source,id,traceId,workingDirectory='/',signal,waitMs=1500}) {
 const files=new Set(execFileSync('git',['-C',source.repository,'ls-tree','-r','--name-only',source.revision],{encoding:'utf8',maxBuffer:4*1024*1024}).trim().split('\n'));
 const deadline=Date.now()+waitMs;
 let packets=[];
 do {
  signal?.throwIfAborted();
  try{const raw=await backend.run(['logs',`pw-${id}-telemetry`],{signal,maxBuffer:4*1024*1024});packets=normalize(raw,source,traceId,files,workingDirectory);}catch(error){if(signal?.aborted)throw error;if(!/unexpected end|Unexpected end|Unterminated/i.test(error.message))throw error;}
  if(Date.now()<deadline)await delay(Math.min(200,deadline-Date.now()),undefined,{signal});
 }while(Date.now()<deadline);
 return {protocols:['http/json','http/protobuf','grpc'],traceId,packets,spanCount:packets.reduce((n,p)=>n+p.resourceSpans.reduce((m,r)=>m+r.scopeSpans[0].spans.length,0),0)};

}
function normalize(raw,source,traceId,files,workingDirectory){
 const groups=new Map();let count=0;
 for(const line of raw.split('\n').filter(Boolean)){
  const packet=JSON.parse(line);
  for(const resource of packet.resourceSpans??[]){const attrs=new Map((resource.resource?.attributes??[]).map(a=>[a.key,a.value?.stringValue]));const service=attrs.get('service.name');if(typeof service!=='string'||!service||service.length>200)continue;
   for(const scope of resource.scopeSpans??[])for(const span of scope.spans??[]){if(span.traceId!==traceId)continue;if(++count>2048)throw new Error('Telemetry span limit exceeded');if(!/^[a-f0-9]{16}$/i.test(span.spanId??'')||span.parentSpanId&&!/^[a-f0-9]{16}$/i.test(span.parentSpanId))throw new Error('Invalid emitted span identity');
    const attributes=[];for(const a of span.attributes??[]){if(!['code.file.path','code.filepath'].includes(a.key))continue;let value=a.value?.stringValue;if(typeof value!=='string')continue;if(path.posix.isAbsolute(value)&&workingDirectory!=='/'&&value.startsWith(workingDirectory.replace(/\/$/,'')+'/'))value=value.slice(workingDirectory.replace(/\/$/,'').length+1);if(files.has(value))attributes.push({key:'code.file.path',value:{stringValue:value}});}
    // Inclusion and Zend user-function entry are distinct PHP observations.
    // Preserve each marker and file digest so readers cannot promote an
    // included path into execution coverage or a function name into a symbol.
    if(service==='worlds-observed-php-inclusion'&&attributes.some(item=>item.key==='code.file.path')){
      const marker=(span.attributes??[]).find(item=>item.key==='worlds.source.observation')?.value?.stringValue;
      const sourceDigest=(span.attributes??[]).find(item=>item.key==='worlds.source.digest')?.value?.stringValue;
      if(span.name==='observed-source-include'&&marker==='include'&&/^sha256:[a-f0-9]{64}$/u.test(sourceDigest??''))attributes.push({key:'worlds.source.observation',value:{stringValue:'include'}},{key:'worlds.source.digest',value:{stringValue:sourceDigest}});
      else attributes.length=0;
    }
    if(service==='worlds-observed-php-function'&&attributes.some(item=>item.key==='code.file.path')){
      const marker=(span.attributes??[]).find(item=>item.key==='worlds.source.observation')?.value?.stringValue;
      const sourceDigest=(span.attributes??[]).find(item=>item.key==='worlds.source.digest')?.value?.stringValue;
      const functionName=(span.attributes??[]).find(item=>item.key==='code.function.name')?.value?.stringValue;
      if(span.name==='observed-source-function-entry'&&marker==='function-entry'&&/^sha256:[a-f0-9]{64}$/u.test(sourceDigest??'')
        &&typeof functionName==='string'&&functionName.length>0&&Buffer.byteLength(functionName)<=256&&!/[\x00-\x1f]/u.test(functionName))
        attributes.push({key:'worlds.source.observation',value:{stringValue:'function-entry'}},{key:'worlds.source.digest',value:{stringValue:sourceDigest}},{key:'code.function.name',value:{stringValue:functionName}});
      else attributes.length=0;
    }
    const normalized={traceId,spanId:span.spanId,...(span.parentSpanId?{parentSpanId:span.parentSpanId}:{}),name:'observed-runtime-span',attributes};
    const spans=groups.get(service)??new Map();const previous=spans.get(span.spanId);if(previous&&JSON.stringify(previous)!==JSON.stringify(normalized))throw new Error('Conflicting emitted span identity');spans.set(span.spanId,normalized);groups.set(service,spans);
   }
  }
 }
 if(!groups.size)return [];
 return [{resourceSpans:[...groups].map(([service,spans])=>({resource:{attributes:[{key:'service.name',value:{stringValue:service}},{key:'qa.repository.id',value:{stringValue:source.repositoryId}},{key:'vcs.ref.head.revision',value:{stringValue:source.revision}}]},scopeSpans:[{spans:[...spans.values()]}]}))}];
}
