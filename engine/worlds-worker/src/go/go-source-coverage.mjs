import {embeddedFileBuildCommands} from '@thewrkr/worlds-worker/build/embedded-file-build-commands';
import {normalizeGoInitializationDemand} from '@thewrkr/worlds-worker/go/go-initialization-demand';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {goTraceRecipe,goTraceInstrumentationDigest} from '@thewrkr/worlds-worker/go/go-source-trace';

// Official Go coverage, not OTel. Counters delimit an observation window;
// concurrent background work means these are never request-causality spans.
const probe=`package main
import ("os"; "path/filepath"; "runtime/coverage"; "time")
func init(){if os.Getenv("PW_GO_COVERAGE")!="1" {return}; go func(){root:="/tmp/pw-go-coverage"; os.MkdirAll(root,0700); for {for _,phase:=range []string{"before","after"}{request:=filepath.Join(root,phase+".request"); if _,e:=os.Stat(request);e!=nil {continue}; os.Remove(request); dir:=filepath.Join(root,phase); e:=os.Mkdir(dir,0700); if e==nil && phase=="after" {e=pwStopRequestTrace()}; if e==nil {e=coverage.WriteMetaDir(dir)}; if e==nil {e=coverage.WriteCountersDir(dir)}; if e==nil && phase=="before" {e=pwStartRequestTrace()}; result:="ok";if e!=nil {result=e.Error()}; os.WriteFile(filepath.Join(root,phase+".result"),[]byte(result),0600)}; time.Sleep(5*time.Millisecond)}}()}
`;
const client=`package main
import("os";"path/filepath";"time";"fmt";"strings")
func main(){if len(os.Args)!=2 || (os.Args[1]!="before"&&os.Args[1]!="after"){os.Exit(2)}; root:="/tmp/pw-go-coverage";phase:=os.Args[1];if phase=="after" {settled:=false;for i:=0;i<1000;i++ {entries,e:=os.ReadDir(root);if e!=nil{panic(e)};active:=false;for _,entry:=range entries{if strings.HasPrefix(entry.Name(),"active-"){active=true;break}};if !active{settled=true;break};time.Sleep(5*time.Millisecond)};if !settled{panic("HTTP handlers have not completed before coverage snapshot")}};if e:=os.MkdirAll(root,0700);e!=nil{panic(e)};if e:=os.WriteFile(filepath.Join(root,phase+".request"),nil,0600);e!=nil{panic(e)};for i:=0;i<1000;i++ {b,e:=os.ReadFile(filepath.Join(root,phase+".result"));if e==nil {if string(b)!="ok"{panic(string(b))};fmt.Print("ok");return};time.Sleep(5*time.Millisecond)};panic("coverage snapshot timeout")}
`;
const instrumentedGoCache='/root/.cache/go-build/worlds-instrumented';
export const goCoverageInstrumentationDigest='sha256:'+createHash('sha256').update(probe+'\0'+client+'\0'+goTraceInstrumentationDigest+'\0'+instrumentedGoCache+'\0'+goCoverageRecipe.toString()+'\0'+goCoverageBuildStages.toString()).digest('hex');
export function goCoverageRecipe({target,goVersion,revision,initializationDemand,carrierDemand,evaluationDemand,workbench=false}) {
  if(!/^\.\/?(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?$/.test(target)||target.split('/').includes('..')||!/^1\.\d+$/.test(goVersion)||Number(goVersion.split('.')[1])<20)throw new Error('Go coverage requires a safe admitted main target and Go 1.20+');
  const file=path.posix.join(target,'zz_worlds_coverage.go');
  if(initializationDemand!==undefined&&(!initializationDemand||typeof initializationDemand!=='object'||Array.isArray(initializationDemand)||Object.keys(initializationDemand).some(key=>!['units','priorUnits','workAllowance','startupPackages'].includes(key))))throw Error('Invalid internal Go initialization request');
  const demand=initializationDemand===undefined?undefined:normalizeGoInitializationDemand({...initializationDemand,revision,target});
  if(carrierDemand!==undefined&&carrierDemand.request?.revision!==revision)throw Error('Carrier demand revision differs from source capsule');
  if(evaluationDemand!==undefined&&evaluationDemand.request?.revision!==revision)throw Error('Evaluation demand revision differs from source capsule');
  const trace=goTraceRecipe({target,goVersion,initializationDemand:demand,carrierDemand,evaluationDemand,workbench});
  // Native fact collection exports uninstrumented packages before source
  // rewriting. Keep that cache separate from the covered executable: Go
  // toolchains can otherwise reuse original exports and omit inserted probes.
  // A persistent instrumented cache still permits normal incremental builds.
  const coverageProbe=embeddedFileBuildCommands({file,content:probe,exclusive:true});
  const coverageClient=embeddedFileBuildCommands({file:'/tmp/pw-coverage-client.go',content:client,after:'go build -o /out/pw-coverage-client /tmp/pw-coverage-client.go'});
  const applicationFinish=[`RUN --mount=type=cache,target=/root/.cache/go-build --mount=type=cache,target=/go/pkg/mod GOCACHE=${instrumentedGoCache} go build ${trace.flags} -cover -covermode=atomic -o /out/worlds-app ${target}`,
    // `covdata` stopped being a stable file under GOTOOLDIR in Go 1.26.
    // Build the official standard-library command with the selected pinned Go
    // toolchain instead of copying an internal implementation path.
    'RUN --mount=type=cache,target=/root/.cache/go-build go build -o /out/pw-covdata cmd/covdata && go version > /out/pw-go-version'];
  const coverageRuntime=['COPY --from=build /out/pw-coverage-client /pw-coverage-client','COPY --from=build /out/pw-covdata /pw-covdata','COPY --from=build /out/pw-go-version /pw-go-version',`LABEL dev.worlds.go-coverage="${goCoverageInstrumentationDigest}"`,'ENV PW_GO_COVERAGE=1'];
  return {stages:trace.stages,
    selectedBuild:['RUN mkdir -p /out',...coverageProbe,...trace.selectedBuild],
    applicationBuild:[...coverageClient,...trace.applicationBuild,...applicationFinish],
    evidenceBuild:trace.evidenceBuild,demandSteps:trace.demandSteps,
    applicationRuntime:[...trace.applicationRuntime,...coverageRuntime],evidenceRuntime:trace.evidenceRuntime,
    build:[`# worlds-go-coverage ${goCoverageInstrumentationDigest}`,...coverageProbe,...coverageClient,...trace.build,...applicationFinish],
    runtime:[...trace.runtime,...coverageRuntime]};
}
/** Both branches inherit the same unmodified selected source and injected probes.
 * Evidence-only inputs belong after the fork, never in the application branch. */
export function goCoverageBuildStages({recipe,baseImage,workdir,nativeOnly=false,compilerParallelism=1,compilerThreads=compilerParallelism}) {
  if(typeof baseImage!=='string'||!/^golang:1\.[0-9]+-alpine$/u.test(baseImage)||typeof workdir!=='string'||!(workdir==='/src'||workdir.startsWith('/src/'))||/[\\\0\r\n]/u.test(workdir)||workdir.split('/').includes('..'))throw Error('Invalid selected Go build stage');
  if(typeof nativeOnly!=='boolean')throw Error('Invalid native-only build selection');
  if(!Number.isSafeInteger(compilerParallelism)||compilerParallelism<1||compilerParallelism>64)throw Error('Invalid Go compiler parallelism');
  if(!Number.isSafeInteger(compilerThreads)||compilerThreads<compilerParallelism||compilerThreads>64)throw Error('Invalid Go compiler thread count');
  // BuildKit limits vertices, while the Go toolchain independently fans out
  // package compilation. Bind both controls to the owned build lease so one
  // generated dependency cannot consume the whole worker. This changes only
  // build scheduling; it never changes source, dependencies, or execution.
  // Threads follow the lease's CPUs: the analyzers and the compiler collect
  // garbage in parallel without starting more compiler processes. Only -p
  // (part of \`go env\`, hence of the build identity) stays memory-bounded.
  const compilerResourcePolicy=`ENV GOMAXPROCS=${compilerThreads} GOFLAGS="-p=${compilerParallelism}"`;
  return [...(nativeOnly?[]:recipe.stages),`FROM ${baseImage} AS pw-go-selected`,compilerResourcePolicy,'WORKDIR /src','COPY . .',`WORKDIR ${workdir}`,...recipe.selectedBuild,
    ...(!nativeOnly?['FROM pw-go-selected AS build',...recipe.applicationBuild]:[]),
    'FROM pw-go-selected AS pw-go-evidence',...recipe.evidenceBuild];
}

// Each coverage step runs inside the service container, beside whatever else
// the host runs (a demand's evidence work starts with the service). On a
// 2-vCPU host a step that finishes in 3-4 s idle took 8-9 s beside a 2-CPU Go
// compile in WSL, against a 10 s bound; the bound is now 30 s per step. It
// only bounds a hung step; it changes no observation.
const coverageStepTimeoutMs=30000;
const snapshotPhases=new WeakMap();
export async function snapshotGoCoverage({backend,session,phase,signal}) {
  if(!['before','after'].includes(phase)||session?.receipt?.name!==`pw-service-${session.id}`)throw new Error('Invalid owned Go coverage snapshot');
  const epoch=session.receipt.stateCheckpoints?.length??0;
  const prior=snapshotPhases.get(session);
  if((phase==='before'&&prior!==undefined)||(phase==='after'&&(prior?.phase!=='before'||prior.epoch!==epoch)))throw new Error('Coverage snapshots require one before and one after per service process');
  snapshotPhases.set(session,{epoch,phase});
  const name=session.receipt.name;
  const step=async(label,operation)=>{try{return await operation();}catch(error){
    // These labels expose the owned boundary that failed without serializing
    // backend stderr, application output, or request data into proof receipts.
    throw Object.assign(new Error(`Go coverage ${phase} ${label} failed`),{code:`GO_COVERAGE_${phase.toUpperCase()}_${label.toUpperCase()}_FAILED`,details:{kind:'go-coverage-snapshot',phase,step:label},cause:error});
  }};
  const inspection=JSON.parse(await step('identity',()=>backend.run(['inspect',name],{signal})))[0];
  if(inspection?.Config?.Labels?.['dev.worlds.assurance-service']!==session.id||inspection.Image!==session.receipt.image||inspection.Config.Labels['dev.worlds.go-coverage']!==goCoverageInstrumentationDigest)throw new Error('Go coverage cell identity mismatch');
  await step('result-clean',()=>backend.run(['exec',name,'test','!','-e',`/tmp/pw-go-coverage/${phase}.result`],{signal,timeout:coverageStepTimeoutMs}));
  await step('directory-clean',()=>backend.run(['exec',name,'test','!','-e',`/tmp/pw-go-coverage/${phase}`],{signal,timeout:coverageStepTimeoutMs}));
  await step('capture',()=>backend.run(['exec',name,'/pw-coverage-client',phase],{signal,timeout:coverageStepTimeoutMs}));
  await step('format',()=>backend.run(['exec',name,'/pw-covdata','textfmt',`-i=/tmp/pw-go-coverage/${phase}`,`-o=/tmp/pw-go-coverage/${phase}.txt`],{signal,timeout:coverageStepTimeoutMs}));
  const profile=await step('profile',()=>backend.run(['exec',name,'cat',`/tmp/pw-go-coverage/${phase}.txt`],{signal}));
  if(Buffer.byteLength(profile)>8*1024*1024)throw new Error('Coverage profile exceeds bound');
  return {profile,sessionId:session.id,image:session.receipt.image,revision:session.receipt.revision,phase,compiler:(await step('compiler',()=>backend.run(['exec',name,'cat','/pw-go-version'],{signal}))).trim(),capturedAt:new Date().toISOString()};
}
/** The same container writable layer survives stop/start. Remove only the
 * instrumenter's private scratch after the prior process was captured and the
 * owned state checkpoint has restarted the service. Never join two processes'
 * counters or reuse a prior process's request.trace. */
export async function resetGoCoverageAfterRestart({backend,session,checkpoint,signal}) {
  const prior=snapshotPhases.get(session),receipt=session?.receipt,checkpoints=receipt?.stateCheckpoints;
  if(prior?.phase!=='after'||!Array.isArray(checkpoints)||checkpoints.length!==prior.epoch+1||checkpoints.at(-1)!==checkpoint&&JSON.stringify(checkpoints.at(-1))!==JSON.stringify(checkpoint)||receipt?.name!==`pw-service-${session.id}`)throw new Error('Go coverage reset requires a captured process and one owned restart');
  const inspection=JSON.parse(await backend.run(['inspect',receipt.name],{signal}))[0];
  if(inspection?.Image!==receipt.image||inspection?.Config?.Labels?.['dev.worlds.assurance-service']!==session.id||inspection?.Config?.Labels?.['dev.worlds.go-coverage']!==goCoverageInstrumentationDigest||inspection?.State?.Running!==true)throw new Error('Go coverage reset cell identity mismatch');
  await backend.run(['exec',receipt.name,'rm','-rf','--','/tmp/pw-go-coverage'],{signal,timeout:10000});
  await backend.run(['exec',receipt.name,'test','!','-e','/tmp/pw-go-coverage/request.trace'],{signal,timeout:10000});
  snapshotPhases.delete(session);
}
function parseProfile(text){const lines=text.trim().split('\n');if(lines.shift()!=='mode: atomic')throw new Error('Coverage must use atomic counters');const blocks=new Map();for(const line of lines){const match=/^(.+):(\d+)\.(\d+),(\d+)\.(\d+) (\d+) (\d+)$/.exec(line);if(!match||match.slice(2).some(v=>!Number.isSafeInteger(Number(v)))||Number(match[2])<1||Number(match[4])<Number(match[2]))throw new Error('Malformed Go profile');const key=match.slice(1,7).join(':');if(blocks.has(key))throw new Error('Duplicate Go coverage block');const count=Number(match[7]);if(!Number.isSafeInteger(count))throw new Error('Coverage count out of bounds');blocks.set(key,{file:match[1],startLine:Number(match[2]),endLine:Number(match[4]),statements:Number(match[6]),count});}return blocks;}
export function deriveGoCoverageWindow({before,after,moduleName,moduleDirectory='.',sourceFiles,revision,image,requestDigest}){
  if(before.phase!=='before'||after.phase!=='after'||!before.sessionId||before.sessionId!==after.sessionId||before.image!==image||after.image!==image||before.revision!==revision||after.revision!==revision||before.compiler!==after.compiler||!/^sha256:[a-f0-9]{64}$/.test(image)||!/^sha256:[a-f0-9]{64}$/.test(requestDigest)||!Array.isArray(sourceFiles)||!moduleName)throw new Error('Coverage identity mismatch');
  const baseline=parseProfile(before.profile),end=parseProfile(after.profile),executed=[];
  if(baseline.size!==end.size)throw new Error('Coverage metadata changed during request');
  for(const [key,block] of end){const prior=baseline.get(key);if(!prior||block.count<prior.count)throw new Error('Coverage counters changed incompatibly');if(block.count===prior.count)continue;if(!block.file.startsWith(moduleName+'/'))continue;const file=path.posix.join(moduleDirectory,block.file.slice(moduleName.length+1));if(!sourceFiles.includes(file))continue;executed.push({path:file,startLine:block.startLine,endLine:block.endLine,statements:block.statements,delta:block.count-prior.count});}
  return {kind:'GoSourceExecutionWindow',version:1,scope:'request-window-not-exclusive-causality',nativeParity:'requires-independent-native-observation',sessionId:before.sessionId,revision,image,compiler:after.compiler,instrumentationDigest:goCoverageInstrumentationDigest,requestDigest,startedAt:before.capturedAt,finishedAt:after.capturedAt,baselineDigest:'sha256:'+createHash('sha256').update(before.profile).digest('hex'),finalDigest:'sha256:'+createHash('sha256').update(after.profile).digest('hex'),executed};
}

/** Compatible consumer: reports window coverage only, never trace/service
 * causality. Callers must supply the independently bound source/image/request. */
export function assessGoSourceExecution(window,{revision,image,sessionId,requestDigest,requiredPaths}){
  if(window?.kind!=='GoSourceExecutionWindow'||window.version!==1||window.scope!=='request-window-not-exclusive-causality'||window.revision!==revision||window.image!==image||window.sessionId!==sessionId||typeof sessionId!=='string'||!sessionId||window.requestDigest!==requestDigest||window.instrumentationDigest!==goCoverageInstrumentationDigest||!Array.isArray(window.executed)||!Array.isArray(requiredPaths)||requiredPaths.some(p=>typeof p!=='string'||!p||path.posix.isAbsolute(p)||p.split('/').includes('..')))throw new Error('Source execution evidence does not match the requested observation');
  if(window.executed.some(b=>typeof b.path!=='string'||!Number.isSafeInteger(b.delta)||b.delta<=0||!Number.isSafeInteger(b.startLine)||b.startLine<1||!Number.isSafeInteger(b.endLine)||b.endLine<b.startLine))throw new Error('Invalid source execution blocks');
  const covered=requiredPaths.filter(p=>window.executed.some(b=>b.path===p));
  return {scope:window.scope,coveredPaths:covered,missingPaths:requiredPaths.filter(p=>!covered.includes(p)),causalCertification:false};
}
