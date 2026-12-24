import {goDeclarationIdentityFailureCondition} from '@thewrkr/worlds-contracts/go-declaration-identities';
import {readDockerInspect} from '@thewrkr/worlds-worker/container/docker-inspect-read';
import {readOwnedContainerDiff,transientEngineFailure} from '@thewrkr/worlds-worker/container/owned-container-engine';
import {markCompilerFailure} from '@thewrkr/worlds-core/core/compiler-failure-diagnostic';
import {projectGoDeclarationIdentities,selectGoDeclarationIdentities,validateGoDeclarationIdentities} from '../../../worlds-contracts/src/go-declaration-identities.mjs';
import {normalizeGoLiteralCallables} from '../../../worlds-contracts/src/go-literal-callables.mjs';
import {readGoCompilerSourceFiles} from '@thewrkr/worlds-worker/go/go-compiler-source-files';
import {mergeGoInstantiationSidecar,normalizeGoInstantiatedEffects,goInstantiatedDeclarationPriorityRoots,goInstantiatedProjectionRoots} from '../../../worlds-contracts/src/go-instantiated-effects.mjs';
import {projectGoCallInstantiationIndex,validateGoCallInstantiationIndex} from '../../../worlds-contracts/src/go-call-instantiation.mjs';
import {goBindingActualInputs} from "../../../worlds-contracts/src/go-variadic-pack.mjs";
import {normalizeGoEvaluationDemand,assertGoEvaluationDemandBinding,goEvaluationSummaryDemandReceipts,assertGoEvaluationDemandPublishedInstances} from '@thewrkr/worlds-worker/go/go-evaluation-demand';
import {createGoSourceCatalogEvidence} from '@thewrkr/worlds-worker/go/go-source-coordinate-remapping';
import {normalizeGoCarrierDemand,assertGoCarrierDemandBinding} from '@thewrkr/worlds-worker/go/go-writer-demand';
import {indexGoCompilerSupplementUnits,goEvaluationPrerequisiteOwners} from '@thewrkr/worlds-worker/go/go-compiler-evidence-supplement';
import {readGoCarrierFlow,projectGoCarrierFlow,goCarrierWriterCandidates} from '@thewrkr/worlds-worker/go/go-carrier-flow';
import {embeddedFileBuildCommands} from '@thewrkr/worlds-worker/build/embedded-file-build-commands';
import {normalizeGoInitializationDemand,assertGoInitializationDemandBinding} from '@thewrkr/worlds-worker/go/go-initialization-demand';
import {verifiedGoLiteralEvaluationDelivery,readGoEvaluationProvenance,projectGoEvaluationProvenance} from '@thewrkr/worlds-worker/go/go-evaluation-provenance';
import {createGoTraceSourceMapper,goPhysicalSourceCoordinates,isGoPhysicalSourceCoordinates,assertGoCoordinateParity,goSourceInventoryDigest} from '@thewrkr/worlds-worker/go/go-source-coordinates';
import {projectGoInitializationCallees} from '@thewrkr/worlds-worker/go/go-initialization-callees';
import {readGoArgumentCopies,projectGoArgumentCopies} from '@thewrkr/worlds-worker/go/go-argument-copies';
import {readGoDependencyInitialization,projectGoDependencyInitialization,projectGoStartupFlow} from '@thewrkr/worlds-worker/go/go-dependency-initialization';
import {readGoRepositoryEffects,projectGoRepositoryEffects,repositoryDependencyAuditCalls,admittedGoEffectReferences,goEffectRefKey,combineGoEffects,registryForGoEffects} from '@thewrkr/worlds-worker/go/go-repository-effects';
import {deriveGoResultCallWrites} from '@thewrkr/worlds-worker/go/go-result-aliases';
import {deriveGoObservedCalls,encodeGoObservedCallGroups} from '@thewrkr/worlds-contracts/go-observed-calls';
import {projectGoDependencyEffects} from '@thewrkr/worlds-worker/go/go-dependency-effects';
import {createGoBindingShardReader,selectGoBindingShards,goBindingRequestBytes} from '@thewrkr/worlds-worker/go/go-call-binding-shards';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const goCompilerProjectionTransportBytes=16*1024*1024;

const evaluationSource=readFileSync(new URL('../instrumentation/go-evaluation-provenance.go',import.meta.url),'utf8');
const carrierCoreSource=readFileSync(new URL('../instrumentation/go-carrier-flow.go',import.meta.url),'utf8');
const carrierAdapterSource=readFileSync(new URL('../instrumentation/go-carrier-flow-adapter.go',import.meta.url),'utf8');
const carrierProjectionSource=readFileSync(new URL('./go-carrier-flow.mjs',import.meta.url),'utf8');
const carrierFrontierSource=readFileSync(new URL('../../../worlds-contracts/src/go-carrier-writer-frontier.mjs',import.meta.url),'utf8');
const carrierContractSource=readFileSync(new URL('../../../worlds-contracts/src/go-carrier-flow.mjs',import.meta.url),'utf8');
const evaluationProjectionSource=readFileSync(new URL('./go-evaluation-provenance.mjs',import.meta.url),'utf8');
export const goEvaluationPolicyDigest='sha256:'+createHash('sha256').update(evaluationSource).digest('hex');
export const goCarrierPolicyDigest='sha256:'+createHash('sha256').update('go-carrier-flow-policy-v1\0'+[carrierCoreSource,carrierAdapterSource,evaluationSource].map(source=>'sha256:'+createHash('sha256').update(source).digest('hex')).map(value=>Buffer.byteLength(value)+':'+value).join('')).digest('hex');
const coordinateSource=readFileSync(new URL('./go-source-coordinates.mjs',import.meta.url),'utf8');
const overlaySource=readFileSync(new URL('../instrumentation/go-http-trace-overlay.go',import.meta.url),'utf8');
const callInstantiationContractSource=readFileSync(new URL('../../../worlds-contracts/src/go-call-instantiation.mjs',import.meta.url),'utf8');
const compilerSourceFilesReaderSource=readFileSync(new URL('./go-compiler-source-files.mjs',import.meta.url),'utf8');
const compilerSourceFileContractSource=readFileSync(new URL('../../../worlds-contracts/src/go-compiler-source-file.mjs',import.meta.url),'utf8');
const evaluationControlFlowContractSource=readFileSync(new URL('../../../worlds-contracts/src/go-evaluation-control-flow.mjs',import.meta.url),'utf8');
const sliceValuesContractSource=readFileSync(new URL('../../../worlds-contracts/src/go-slice-values.mjs',import.meta.url),'utf8');
const callableReturnContractSource=readFileSync(new URL('../../../worlds-contracts/src/go-callable-return.mjs',import.meta.url),'utf8');
const literalCallableContractSource=readFileSync(new URL('../../../worlds-contracts/src/go-literal-callables.mjs',import.meta.url),'utf8');
const closureCaptureContractSource=readFileSync(new URL('../../../worlds-contracts/src/go-closure-captures.mjs',import.meta.url),'utf8');
const instantiatedEffectsContractSource=readFileSync(new URL('../../../worlds-contracts/src/go-instantiated-effects.mjs',import.meta.url),'utf8');
const declarationIdentitiesContractSource=readFileSync(new URL('../../../worlds-contracts/src/go-declaration-identities.mjs',import.meta.url),'utf8');
const instantiatedEffectsSource=readFileSync(new URL('../instrumentation/go-instantiated-effects.go',import.meta.url),'utf8');
const callInstantiationSource=readFileSync(new URL('../instrumentation/go-call-instantiation.go',import.meta.url),'utf8');
const compilerSource=readFileSync(new URL('../instrumentation/go-compiler-facts.go',import.meta.url),'utf8');
const dependencyEffectsSource=readFileSync(new URL('../instrumentation/go-dependency-effects.go',import.meta.url),'utf8');
const dependencyEffectsProjectionSource=readFileSync(new URL('./go-dependency-effects.mjs',import.meta.url),'utf8');
const resultAliasSource=readFileSync(new URL('./go-result-aliases.mjs',import.meta.url),'utf8');
const argumentCopySource=readFileSync(new URL('./go-argument-copies.mjs',import.meta.url),'utf8');
const bindingShardSource=readFileSync(new URL('./go-call-binding-shards.mjs',import.meta.url),'utf8');
const repositoryEffectsSource=readFileSync(new URL('../instrumentation/go-repository-effects.go',import.meta.url),'utf8');
const buildInputsSource=readFileSync(new URL('../instrumentation/go-build-inputs.go',import.meta.url),'utf8');
const repositoryEffectsProjectionSource=readFileSync(new URL('./go-repository-effects.mjs',import.meta.url),'utf8');
const initializationSource=readFileSync(new URL('../instrumentation/go-dependency-initialization.go',import.meta.url),'utf8');
export const goStartupPolicyDigest='sha256:'+createHash('sha256').update('go-startup-flow-v1\0'+'sha256:'+createHash('sha256').update(initializationSource).digest('hex')+goCarrierPolicyDigest).digest('hex');
const initializationProjectionSource=readFileSync(new URL('./go-dependency-initialization.mjs',import.meta.url),'utf8');
const startupContractSource=readFileSync(new URL('../../../worlds-contracts/src/go-startup-flow.mjs',import.meta.url),'utf8');
const initializationDemandSource=readFileSync(new URL('./go-initialization-demand.mjs',import.meta.url),'utf8');
const initializationCalleeSource=readFileSync(new URL('./go-initialization-callees.mjs',import.meta.url),'utf8');
const dependencySource=readFileSync(new URL('../instrumentation/go-dependency-facts.go',import.meta.url),'utf8');
const effectSourceDigest='sha256:'+createHash('sha256').update(dependencyEffectsSource).digest('hex');
export const goEffectsPolicyDigest='sha256:'+createHash('sha256').update('go-shared-effects-policy-v1\0'+[effectSourceDigest,goEvaluationPolicyDigest].map(value=>Buffer.byteLength(value)+':'+value).join('')).digest('hex');
export const goRepositoryAdapterDigest='sha256:'+createHash('sha256').update('go-repository-adapter-v1\0'+Buffer.byteLength(dependencySource)+':'+dependencySource+Buffer.byteLength(repositoryEffectsSource)+':'+repositoryEffectsSource).digest('hex');
const goInitializationAdapterDigest='sha256:'+createHash('sha256').update('go-initialization-adapter-v1\0'+Buffer.byteLength(dependencySource)+':'+dependencySource+Buffer.byteLength(initializationSource)+':'+initializationSource).digest('hex');
// Version 1 collector provenance, independently retained before adding typed
// initializer reads. Never select a legacy authority from artifact metadata.
// Its adapter hashes acquisition d5ef... plus initialization e9a3... using the
// same length-prefixed source scheme above; shared acquisition/policy changes
// require an explicit compatibility review before this authority is reused.
const legacyInitializationAuthority={
  adapterDigest:'sha256:78f84c6705997a1a785a4a17e83b0ceb03ef352cb4e8c533dd1386b6a1327a95',
  acquisitionDigest:'sha256:d5ef5d6809648ac040d605d9e0eef8ff617956df0334c385cec0dd7d00a6dc60',
  policyDigest:'sha256:37e2f5d59e332ebd76e845c002597447ef5e75ee0ba45fb20b6653330c38d02b',
};
// Version 2 authority retains typed own-package reads, before imported reads.
// Like version 1, this is pinned to reviewed collector bytes, never supplied by
// an artifact. Both acquisition and effect policy must still match.
const legacyInitializationReadAuthority={
  adapterDigest:'sha256:b24fda3aff85ef6d6519b8c6927897c20d7fbdfe2a8085fcd102176b3e57c424',
  acquisitionDigest:'sha256:d5ef5d6809648ac040d605d9e0eef8ff617956df0334c385cec0dd7d00a6dc60',
  policyDigest:'sha256:37e2f5d59e332ebd76e845c002597447ef5e75ee0ba45fb20b6653330c38d02b',
};
// Version 3 retains the imported-read authority before optional callee proofs.
const legacyInitializationImportedReadAuthority={
  adapterDigest:'sha256:884506ee5fadfa187e1077c4f5b8548d7c2810345cca358006fba8f641b18283',
  acquisitionDigest:'sha256:d5ef5d6809648ac040d605d9e0eef8ff617956df0334c385cec0dd7d00a6dc60',
  policyDigest:'sha256:37e2f5d59e332ebd76e845c002597447ef5e75ee0ba45fb20b6653330c38d02b',
};
// Go 1.20/1.21 applications emit the legacy trace format. The selected
// application compiler remains unchanged; a separate official Go 1.23 decoder
// reads legacy traces and preserves UserLog source stacks in the modern format.
const legacyTraceDecoderVersion='1.23';
const traceDecoderPolicy=`go-trace-decoder-v4:actual-application>=1.22;parsed>=1.24;legacy=${legacyTraceDecoderVersion}`;
const captureTraceDecoder='RUN mkdir -p /out && if [ -x "$(go env GOTOOLDIR)/trace" ]; then cp "$(go env GOTOOLDIR)/trace" /out/pw-trace; else go build -o /out/pw-trace cmd/trace; fi && go version > /out/pw-trace-decoder-version && sha256sum /out/pw-trace | cut -d " " -f 1 > /out/pw-trace-decoder-sha256';
// A Go 1.21 module may select a newer compiler through its toolchain directive.
// Choose against the actual build toolchain, never silently substitute either
// the application compiler or a different modern decoder patch version.
const selectLegacyTraceDecoder='RUN selectedGoVersion="$(go env GOVERSION)" && minor="${selectedGoVersion#go1.}" && minor="${minor%%.*}" && case "$minor" in ""|*[!0-9]*) exit 1 ;; esac && if [ "$minor" -lt 22 ]; then mkdir -p /out && cp /tmp/pw-legacy-trace-decoder/pw-trace /tmp/pw-legacy-trace-decoder/pw-trace-decoder-version /tmp/pw-legacy-trace-decoder/pw-trace-decoder-sha256 /out/; else '+captureTraceDecoder.slice(4)+'; fi';
const observationSystemPaths=['/bin','/sbin','/usr/bin','/usr/sbin','/usr/local/bin','/lib','/lib64','/usr/lib'];
const protectsGoObservationPath=value=>value==='/worlds-app'||/^\/pw-[^/]+(?:\/|$)/u.test(value)||observationSystemPaths.some(root=>value===root||value.startsWith(root+'/'));
export const goTraceProbe=String.raw`package main
import("os";"runtime/trace";"fmt")
type pwTraceWriter struct{ file *os.File; bytes int; failure error }
func (w *pwTraceWriter) Write(p []byte)(int,error){if w.bytes+len(p)>16*1024*1024 {w.failure=fmt.Errorf("request trace exceeded 16 MiB");return 0,w.failure};n,e:=w.file.Write(p);w.bytes+=n;if e!=nil {w.failure=e};return n,e}
var pwTraceOutput *pwTraceWriter
func pwStartRequestTrace()error{f,e:=os.OpenFile("/tmp/pw-go-coverage/request.trace",os.O_WRONLY|os.O_CREATE|os.O_EXCL,0600);if e!=nil{return e};w:=&pwTraceWriter{file:f};if e=trace.Start(w);e!=nil{f.Close();return e};pwTraceOutput=w;return nil}
func pwStopRequestTrace()error{if pwTraceOutput==nil{return fmt.Errorf("request trace not started")};trace.Stop();e:=pwTraceOutput.file.Close();if pwTraceOutput.failure!=nil{return pwTraceOutput.failure};return e}
`;
const eventReader=String.raw`package main
import("bufio";"encoding/json";"fmt";"os";"os/exec";"strings";"strconv")
func main(){
 version,e:=os.ReadFile("/pw-trace-decoder-version");if e!=nil{panic(e)};fields:=strings.Fields(string(version));if len(fields)!=4||fields[0]!="go"||fields[1]!="version"||!strings.HasPrefix(fields[2],"go1."){panic("invalid selected trace decoder version")};minor,e:=strconv.Atoi(strings.Split(strings.TrimPrefix(fields[2],"go1."),".")[0]);if e!=nil{panic(e)};mode:="-d=1";if minor>=24{mode="-d=parsed"}
 command:=exec.Command("/pw-trace",mode,"/tmp/pw-go-coverage/request.trace");command.Stderr=os.Stderr;pipe,e:=command.StdoutPipe();if e!=nil{panic(e)};if e=command.Start();e!=nil{panic(e)};defer func(){command.Process.Kill();command.Wait()}()
 size,events,expanded:=0,0,0;emit:=func(value interface{}){bytes,e:=json.Marshal(value);if e!=nil{panic(e)};size+=len(bytes)+1;if size>8*1024*1024{panic("request trace event blocks exceeded 8 MiB")};if _,e=os.Stdout.Write(append(bytes,'\n'));e!=nil{panic(e)}}
 emit([]interface{}{"GoTraceEventBlocks",2});bodies:=map[string]int{};lines:=map[string]int{};header:="";var body strings.Builder
 flush:=func(){if header==""{return};events++;if events>100000{panic("request trace event bound exceeded")};text:=body.String();expanded+=len(header)+1+len(text);if expanded>128*1024*1024{panic("request trace expanded processing bound exceeded")};id,ok:=bodies[text];if !ok{id=len(bodies);bodies[text]=id;refs:=[]int{};if text!=""{for _,line:=range strings.Split(strings.TrimSuffix(text,"\n"),"\n"){lineID,seen:=lines[line];if !seen{lineID=len(lines);lines[line]=lineID;emit([]interface{}{"line",lineID,line})};refs=append(refs,lineID)}};emit([]interface{}{"body",id,refs})};emit([]interface{}{"event",header,id});header="";body.Reset()}
 scanner:=bufio.NewScanner(pipe);scanner.Buffer(make([]byte,4096),1024*1024)
 for scanner.Scan(){line:=scanner.Text();if strings.HasPrefix(line,"M="){flush();if strings.Contains(line," Category=\"pw.") || (strings.Contains(line," StateTransition ") && (strings.Contains(line," Resource=Goroutine(") || strings.Contains(line," GoID="))){header=line};continue};if header!=""{if body.Len()+len(line)+1>8*1024*1024{panic("request trace event body exceeded 8 MiB")};body.WriteString(line);body.WriteByte('\n')}}
 if e=scanner.Err();e!=nil{panic(e)};flush();if e=command.Wait();e!=nil{panic(e)};emit([]interface{}{"end",events,len(bodies)});fmt.Fprint(os.Stderr,"")
}
`;

/** Lossless transport decoding; never concatenate the expanded event stream. */
function* goTraceEventBlocks(decoded) {
  if(typeof decoded!=='string'||Buffer.byteLength(decoded)>8*1024*1024)throw Error('Go trace transport exceeds capture bound');
  const encoded=decoded.startsWith('['),rows=decoded.split('\n');
  if(!encoded){let block=[];for(const line of rows){if(line.startsWith('M=')){if(block.length)yield block;block=[line];}else if(block.length)block.push(line);}if(block.length)yield block;return;}
  // OCI transport may trim the final newline; only the exact end record proves completion.
  if(rows.at(-1)==='')rows.pop();
  const signature=JSON.parse(rows.shift());if(!Array.isArray(signature)||signature.length!==2||signature[0]!=='GoTraceEventBlocks'||![1,2].includes(signature[1]))throw Error('Unsupported Go trace event blocks');
  const version=signature[1],bodies=[],dictionary=[],dictionaryBytes=[],used=new Set(),usedLines=new Set(),unique=new Set(),uniqueLines=new Set();let events=0,expanded=0,references=0,storedBodyBytes=0,ended=false;
  for(let index=0;index<rows.length;index++){
    const row=JSON.parse(rows[index]);if(!Array.isArray(row)||row.length!==3||ended)throw Error('Invalid Go trace event block record');
    if(row[0]==='line'&&version===2){
      if(!Number.isSafeInteger(row[1])||row[1]!==dictionary.length||typeof row[2]!=='string'||row[2].includes('\n')||row[2].startsWith('M=')||Buffer.byteLength(row[2])>=1024*1024||uniqueLines.has(row[2]))throw Error('Invalid Go trace line definition');
      uniqueLines.add(row[2]);dictionary.push(row[2]);dictionaryBytes.push(Buffer.byteLength(row[2])+1);
    }else if(row[0]==='body'){
      if(!Number.isSafeInteger(row[1])||row[1]!==bodies.length||bodies.length>=100000)throw Error('Invalid Go trace event body definition');
      let lines,identity,declaredBytes;
      if(version===1){
        if(typeof row[2]!=='string'||(row[2]!==''&&!row[2].endsWith('\n')))throw Error('Invalid Go trace event body definition');
        lines=row[2]===''?[]:row[2].slice(0,-1).split('\n');identity=row[2];
      }else{
        if(!Array.isArray(row[2])||(references+=row[2].length)>8*1024*1024||row[2].some(id=>!Number.isSafeInteger(id)||id<0||id>=dictionary.length))throw Error('Invalid Go trace body line reference');
        declaredBytes=0;for(const id of row[2]){declaredBytes+=dictionaryBytes[id];if(declaredBytes>8*1024*1024||storedBodyBytes+declaredBytes>128*1024*1024)throw Error('Go trace stored body processing bound exceeded');}
        identity=JSON.stringify(row[2]);lines=row[2].map(id=>{usedLines.add(id);return dictionary[id];});
      }
      if(unique.has(identity)||(version===1&&lines.some(line=>line.startsWith('M=')||Buffer.byteLength(line)>=1024*1024)))throw Error('Invalid Go trace event body boundary');
      const bytes=declaredBytes??lines.reduce((n,line)=>n+Buffer.byteLength(line)+1,0);if(bytes>8*1024*1024)throw Error('Go trace event body exceeds capture bound');
      storedBodyBytes+=bytes;if(storedBodyBytes>128*1024*1024)throw Error('Go trace stored body processing bound exceeded');
      unique.add(identity);bodies.push({lines,bytes});
    }else if(row[0]==='event'){
      if(typeof row[1]!=='string'||!row[1].startsWith('M=')||row[1].includes('\n')||Buffer.byteLength(row[1])>=1024*1024||!Number.isSafeInteger(row[2])||row[2]<0||row[2]>=bodies.length||++events>100000)throw Error('Invalid Go trace event reference');
      const body=bodies[row[2]];expanded+=Buffer.byteLength(row[1])+1+body.bytes;if(expanded>128*1024*1024)throw Error('Go trace expanded processing bound exceeded');used.add(row[2]);yield [row[1],...body.lines];
    }else if(row[0]==='end'){
      if(row[1]!==events||row[2]!==bodies.length||used.size!==bodies.length||usedLines.size!==dictionary.length||index!==rows.length-1)throw Error('Invalid Go trace event block completion');ended=true;
    }else throw Error('Unknown Go trace event block record');
  }
  if(!ended)throw Error('Incomplete Go trace event block stream');
}

const evaluationDemandContractSource=readFileSync(new URL('../../../worlds-contracts/src/go-evaluation-demand.mjs',import.meta.url),'utf8');
const evaluationDemandSource=readFileSync(new URL('./go-evaluation-demand.mjs',import.meta.url),'utf8');
const evaluationSummaryDemandNativeSource=readFileSync(new URL('../instrumentation/go-evaluation-summary-demand.go',import.meta.url),'utf8');
const carrierDemandSource=readFileSync(new URL('./go-writer-demand.mjs',import.meta.url),'utf8');
const observedCallSource=readFileSync(new URL('../../../worlds-contracts/src/go-observed-calls.mjs',import.meta.url),'utf8');
const embeddedFileBuildSource=readFileSync(new URL('../build/embedded-file-build-commands.mjs',import.meta.url),'utf8');
export const goTraceInstrumentationDigest='sha256:'+createHash('sha256').update(evaluationSummaryDemandNativeSource+'\0'+evaluationDemandContractSource+'\0'+evaluationDemandSource+'\0'+observedCallSource+'\0'+carrierDemandSource+'\0'+goTraceEventBlocks.toString()+'\0'+carrierFrontierSource+'\0'+carrierCoreSource+'\0'+carrierAdapterSource+'\0'+carrierProjectionSource+'\0'+carrierContractSource+'\0'+embeddedFileBuildSource+'\0'+evaluationSource+'\0'+evaluationProjectionSource+'\0'+coordinateSource+'\0'+overlaySource+'\0'+goTraceProbe+'\0'+eventReader+'\0'+compilerSource+'\0'+callInstantiationSource+'\0'+callInstantiationContractSource+'\0'+instantiatedEffectsContractSource+'\0'+declarationIdentitiesContractSource+'\0'+callableReturnContractSource+'\0'+sliceValuesContractSource+'\0'+literalCallableContractSource+'\0'+closureCaptureContractSource+'\0'+evaluationControlFlowContractSource+'\0'+compilerSourceFilesReaderSource+'\0'+compilerSourceFileContractSource+'\0'+instantiatedEffectsSource+'\0'+dependencySource+'\0'+dependencyEffectsSource+'\0'+dependencyEffectsProjectionSource+'\0'+bindingShardSource+'\0'+argumentCopySource+'\0'+resultAliasSource+'\0'+repositoryEffectsSource+'\0'+repositoryEffectsProjectionSource+'\0'+goRepositoryAdapterDigest+'\0'+initializationSource+'\0'+initializationProjectionSource+'\0'+startupContractSource+'\0'+initializationCalleeSource+'\0'+initializationDemandSource+'\0'+goInitializationAdapterDigest+'\0'+JSON.stringify(legacyInitializationAuthority)+'\0'+JSON.stringify(legacyInitializationReadAuthority)+'\0'+JSON.stringify(legacyInitializationImportedReadAuthority)+'\0'+traceDecoderPolicy+'\0'+captureTraceDecoder+'\0'+selectLegacyTraceDecoder+'\0'+goTraceRecipe.toString()+'\0'+JSON.stringify(observationSystemPaths)+'\0'+protectsGoObservationPath.toString()+'\0'+assertGoObservationArtifactsUnchanged.toString()+'\0'+readDockerInspect.toString()+'\0'+readOwnedContainerDiff.toString()+'\0'+transientEngineFailure.toString()+'\0'+deriveGoInputCallWrites.toString()+'\0'+deriveGoRequestTrace.toString()+'\0'+collectGoCompilerCalls.toString()+'\0'+collectGoCompilerCallsHeld.toString()+'\0'+projectGoDependencyInventory.toString()).digest('hex');
/** Mount flags every demand step runs with as a build layer. */
export const goEvidenceDemandRunMounts='--mount=type=cache,target=/root/.cache/go-build --mount=type=cache,target=/go/pkg/mod';
/** The workbench's final evidence-stage step: copy the shared Go build and
 * module caches (cache mounts never enter an image) into the image itself, so
 * a demand step applied in a network-none container finds every module and
 * reuses every compiled package. The instrumented application cache stays out. */
/** Where a workbench keeps /out exactly as the demand steps find it in a baked build. */
export const goEvidenceWorkbenchOutBeforeDemand='/pw-go-workbench-out-before-demand';
export const goEvidenceWorkbenchBake='RUN --mount=type=cache,id=/root/.cache/go-build,target=/tmp/pw-cache-go-build --mount=type=cache,id=/go/pkg/mod,target=/tmp/pw-cache-go-mod mkdir -p /root/.cache/go-build /go/pkg/mod && cp -a /tmp/pw-cache-go-build/. /root/.cache/go-build/ && cp -a /tmp/pw-cache-go-mod/. /go/pkg/mod/ && rm -rf /root/.cache/go-build/worlds-instrumented';
function goEvidenceDemandLines(steps){
  return steps.flatMap(step=>step.file!==undefined?embeddedFileBuildCommands({file:step.file,content:step.content}):[`RUN ${goEvidenceDemandRunMounts} ${step.run}`]);
}
export function goTraceRecipe({target,goVersion,initializationDemand,carrierDemand,evaluationDemand,workbench=false}) {
  if(typeof workbench!=='boolean'||workbench&&(initializationDemand!==undefined||carrierDemand!==undefined||evaluationDemand!==undefined))throw Error('A Go evidence workbench is built without demands; they are applied when a proof reads it');
  if(!/^1\.\d+$/.test(goVersion)||Number(goVersion.split('.')[1])<20)throw new Error('Go trace collection requires a declared Go 1.20+ application toolchain');
  if(initializationDemand!==undefined&&(typeof initializationDemand.json!=='string'||initializationDemand.digest!=='sha256:'+createHash('sha256').update(initializationDemand.json).digest('hex')))throw Error('Invalid normalized initialization request');
  if(carrierDemand!==undefined){const {kind,version,...value}=carrierDemand.request??{};const checked=normalizeGoCarrierDemand(value);if(kind!=='GoCarrierDemand'||version!==1||checked.raw!==carrierDemand.raw||checked.digest!==carrierDemand.digest||value.target!==target)throw Error('Invalid normalized carrier request');}
  if(evaluationDemand!==undefined){const {kind,version,...value}=evaluationDemand.request??{};const checked=normalizeGoEvaluationDemand({...value,...(version===3?{version:3}:{})});if(kind!=='GoEvaluationDemand'||version!==checked.request.version||checked.raw!==evaluationDemand.raw||checked.digest!==evaluationDemand.digest||value.target!==target||value.policyDigest!==goEvaluationPolicyDigest)throw Error('Invalid normalized evaluation request');}
  const evaluationDemandPath='/tmp/pw-go-evaluation-demand.json';
  const carrierDemandPath='/tmp/pw-go-carrier-demand.json';
  const demandPath='/tmp/pw-go-initialization-demand.json';
  const legacy=Number(goVersion.split('.')[1])<22;
  const targetFile=target.replace(/\/$/,'')+'/zz_worlds_trace.go';
  const selectedBuild=[
      ...embeddedFileBuildCommands({file:targetFile,content:goTraceProbe,exclusive:true}),
  ];
  const applicationSetup=[
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-trace-overlay.go',content:overlaySource}),
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-trace-events.go',content:eventReader,after:'go build -o /out/pw-trace-events /tmp/pw-go-trace-events.go'}),
  ];
  const carrierSources=(carrierDemand?`PW_GO_CARRIER_FLOW_DEMAND=${carrierDemandPath} `:'')+"PW_GO_CARRIER_FLOW_AGGREGATES=1 PW_GO_CARRIER_FLOW_RECEIVER_POSTSTATE=1 PW_GO_CARRIER_FLOW_DISPATCH=1 PW_GO_CARRIER_FLOW_NO_WRITE_EFFECTS=1 PW_GO_CARRIER_FLOW_SOURCES='[\"/tmp/pw-go-carrier-flow.go\",\"/tmp/pw-go-carrier-flow-adapter.go\"]'";
  // The steps that read a demand, in recipe order. A baked evidence image runs
  // them as cached build layers; a per-revision workbench runs the same steps
  // in an owned container (goEvidenceDemandSteps), so both produce one recipe.
  const demandSteps=[
      ...(evaluationDemand?[{file:evaluationDemandPath,content:evaluationDemand.raw}]:[]),
      ...(carrierDemand?[{file:carrierDemandPath,content:carrierDemand.raw}]:[]),
      {run:`${evaluationDemand?`PW_GO_EVALUATION_DEMAND=${evaluationDemandPath} `:''}${carrierSources} go run /tmp/pw-go-compiler-facts.go /tmp/pw-go-call-instantiation.go /tmp/pw-go-evaluation-summary-demand.go /tmp/pw-go-evaluation-provenance.go /tmp/pw-go-carrier-flow.go /tmp/pw-go-carrier-flow-adapter.go /src ${target} /out/pw-go-compiler-facts.json /tmp/pw-go-evaluation-provenance.go`},
      ...(initializationDemand?[{file:demandPath,content:initializationDemand.json}]:[]),
      {run:`${evaluationDemand?.request.version>=2?`PW_GO_EVALUATION_DEMAND=${evaluationDemandPath} `:''}${carrierSources} go run /tmp/pw-go-dependency-facts.go /tmp/pw-go-call-instantiation.go /tmp/pw-go-instantiated-effects.go /tmp/pw-go-evaluation-summary-demand.go /tmp/pw-go-carrier-flow.go /tmp/pw-go-carrier-flow-adapter.go /tmp/pw-go-evaluation-provenance.go /tmp/pw-go-dependency-effects.go /tmp/pw-go-repository-effects.go /tmp/pw-go-dependency-initialization.go /src ${target} /out/pw-go-dependency-facts.json '["-overlay=/tmp/pw-go-trace/overlay.json","-cover","-covermode=atomic"]' /out/pw-go-compiler-facts.json /tmp/pw-go-dependency-effects.go /out/pw-go-repository-effects.json /tmp/pw-go-repository-effects.go /tmp/pw-go-dependency-facts.go /out/pw-go-dependency-initialization.json /tmp/pw-go-dependency-initialization.go /tmp/pw-go-evaluation-provenance.go${initializationDemand?` ${demandPath}`:''} && chmod 0444 /out/pw-go-compiler-source-files.json /out/pw-go-instantiated-effects.json /out/pw-go-dependency-initialization.json /out/pw-go-repository-effects.json /out/pw-go-dependency-facts.json && chmod -R a=rX /out/pw-go-compiler-source-files`},
  ];
  // Demand-independent layers come first: collector sources and the build
  // input inventory stay cached across proofs of one revision, and only the
  // steps that read a demand rerun when it changes.
  const evidenceBuild=[
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-carrier-flow.go',content:carrierCoreSource}),
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-carrier-flow-adapter.go',content:carrierAdapterSource}),
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-evaluation-provenance.go',content:evaluationSource}),
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-compiler-facts.go',content:compilerSource}),
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-call-instantiation.go',content:callInstantiationSource}),
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-evaluation-summary-demand.go',content:evaluationSummaryDemandNativeSource}),
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-dependency-facts.go',content:dependencySource}),
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-instantiated-effects.go',content:instantiatedEffectsSource}),
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-dependency-effects.go',content:dependencyEffectsSource}),
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-repository-effects.go',content:repositoryEffectsSource}),
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-dependency-initialization.go',content:initializationSource}),
      ...embeddedFileBuildCommands({file:'/tmp/pw-go-build-inputs.go',content:buildInputsSource}),
      // The complete repository input set of this exact build: what a later tree
      // must present unchanged before it can inherit this build's static facts.
      `RUN --mount=type=cache,target=/root/.cache/go-build --mount=type=cache,target=/go/pkg/mod go run /tmp/pw-go-build-inputs.go /src ${target} /out/pw-go-build-inputs.json`,
      // A workbench records /out as the demand steps find it, then warms its
      // caches by running them demand-free; a demand applied later restores
      // this record first (goEvidenceWorkbenchOutBeforeDemand).
      ...(workbench?[`RUN cp -a /out ${goEvidenceWorkbenchOutBeforeDemand}`]:[]),
      ...goEvidenceDemandLines(demandSteps),
      // A workbench keeps this stage's warmed toolchain caches in the image, so
      // a demand applied later runs offline and incrementally (goEvidenceWorkbenchBake).
      ...(workbench?[goEvidenceWorkbenchBake]:[]),
  ];
  const applicationFinish=[
      `RUN --mount=type=cache,target=/root/.cache/go-build --mount=type=cache,target=/go/pkg/mod go run /tmp/pw-go-trace-overlay.go /src ${target} /tmp/pw-go-trace`,
      ...(legacy?['COPY --from=pw-trace-decoder /out/pw-trace /tmp/pw-legacy-trace-decoder/pw-trace','COPY --from=pw-trace-decoder /out/pw-trace-decoder-version /tmp/pw-legacy-trace-decoder/pw-trace-decoder-version','COPY --from=pw-trace-decoder /out/pw-trace-decoder-sha256 /tmp/pw-legacy-trace-decoder/pw-trace-decoder-sha256',selectLegacyTraceDecoder]:[captureTraceDecoder]),
      'RUN cp /tmp/pw-go-trace/catalog.json /out/pw-trace-catalog.json',
  ];
  const runtime=['COPY --from=build /out/pw-trace /pw-trace','COPY --from=build /out/pw-trace-decoder-version /pw-trace-decoder-version','COPY --from=build /out/pw-trace-decoder-sha256 /pw-trace-decoder-sha256','COPY --from=build /out/pw-trace-events /pw-trace-events','COPY --from=build /out/pw-trace-catalog.json /pw-trace-catalog.json','COPY --from=build /out/pw-go-compiler-facts.json /pw-go-compiler-facts.json','COPY --from=build /out/pw-go-compiler-facts.json.bindings /pw-go-binding-shards','COPY --from=build /out/pw-go-dependency-facts.json /pw-go-dependency-facts.json','COPY --from=build /out/pw-go-repository-effects.json /pw-go-repository-effects.json','COPY --from=build /out/pw-go-instantiated-effects.json /pw-go-instantiated-effects.json','LABEL dev.worlds.go-instantiated-effects="1"','COPY --from=build /out/pw-go-compiler-source-files.json /pw-go-compiler-source-files.json','COPY --from=build /out/pw-go-compiler-source-files /pw-go-compiler-source-files','LABEL dev.worlds.go-compiler-source-files="1"','COPY --from=build /out/pw-go-dependency-initialization.json /pw-go-dependency-initialization.json','LABEL dev.worlds.go-source-coordinates="1"','LABEL dev.worlds.go-dependency-initialization="4"','LABEL dev.worlds.go-argument-copies="1"','LABEL dev.worlds.go-call-instantiation="1"','LABEL dev.worlds.go-repository-effects="1"','LABEL dev.worlds.go-evaluation-provenance="5"','LABEL dev.worlds.go-carrier-flow="8"','COPY --from=build /out/pw-go-build-inputs.json /pw-go-build-inputs.json','LABEL dev.worlds.go-build-inputs="1"',`LABEL dev.worlds.go-trace="${goTraceInstrumentationDigest}"`];
  if(evaluationDemand)runtime.push(`LABEL dev.worlds.go-evaluation-demand="${evaluationDemand.digest}"`);
  if(carrierDemand)runtime.push(`LABEL dev.worlds.go-carrier-demand="${carrierDemand.digest}"`);
  if(initializationDemand)runtime.push(`LABEL dev.worlds.go-initialization-demand="${initializationDemand.digest}"`);
  const evidenceRuntime=runtime.filter(line=>line.startsWith('COPY --from=build /out/pw-go-'));
  const applicationRuntime=runtime.filter(line=>!evidenceRuntime.includes(line));
  return {
    stages:legacy?[`FROM golang:${legacyTraceDecoderVersion}-alpine AS pw-trace-decoder`,captureTraceDecoder]:[],
    selectedBuild,applicationBuild:[...applicationSetup,...applicationFinish],evidenceBuild,applicationRuntime,evidenceRuntime,demandSteps,
    build:[...applicationSetup,...selectedBuild,...evidenceBuild,...applicationFinish],
    flags:'-overlay=/tmp/pw-go-trace/overlay.json',runtime,
  };
}

/** Direct HTTP entries retain their original scope. Descendant observations
 * have a separate, non-exhaustive scope rooted only in native goroutine birth
 * records. Existing workers and channel wakeups are not invented descendants. */
export function deriveGoRequestTrace({decoded,catalog,traceId,sourceFiles,sessionId,revision,image,requestDigest,compiler,rawDigest}) {
  if(!/^[a-f0-9]{32}$/.test(traceId)||!Array.isArray(sourceFiles)||!/^sha256:[a-f0-9]{64}$/.test(rawDigest))throw new Error('Invalid Go request trace identity');
  const mapper=catalog?.kind==='GoTraceSourceCatalog'?createGoTraceSourceMapper(catalog,sourceFiles):undefined;
  const coordinateGaps=new Map();
  const noteGaps=(frames,request,source)=>{for(const frame of frames)if(frame.scope==='unresolved'){const gap={request,...(source?{source:{path:source.path,line:source.line}}:{}),frame:frame.raw,reason:frame.mapping.status};coordinateGaps.set(JSON.stringify(gap),gap);if(coordinateGaps.size>10000)throw Error('Go source coordinate gaps exceed capture bound');}};
  const sources=new Set(sourceFiles),active=new Map(),requests=[],observed=new Map(),stacks=new Map(),tasks=[],taskByGoroutine=new Map();
  let lines=[];let events=0,previousTime=null;
  const framesAt=start=>{
    const frames=[];let cursor=start;
    while(cursor<lines.length&&lines[cursor].startsWith('\t')) {
      const fn=/^\t(.+) @ 0x[a-f0-9]+$/u.exec(lines[cursor]);
      const position=/^\t\t(.+):(\d+)$/u.exec(lines[cursor+1]??'');
      if(!fn||!position)throw new Error('Malformed Go source event stack');
      const path=position[1],line=Number(position[2]);
      if(!Number.isSafeInteger(line)||line<(mapper?0:1)||frames.length>=256)throw new Error('Invalid Go source stack coordinate');
      const repositoryPath=path.startsWith('/src/')?path.slice(5):null;
      frames.push(mapper?mapper.resolve({function:fn[1],path,line}):{function:fn[1],path:repositoryPath??path,line,scope:repositoryPath&&sources.has(repositoryPath)?'repository':'external'});cursor+=2;
    }
    return {frames,cursor};
  };
  const eventStacks=index=>{
    let cursor=index+1;const result={stack:[],entryStack:[]};
    while(cursor<lines.length&&!lines[cursor].startsWith('M=')) {
      if(lines[cursor]==='Stack='||lines[cursor]==='TransitionStack=') {
        const key=lines[cursor]==='Stack='?'stack':'entryStack';
        if(result[key].length)throw new Error('Duplicate Go event stack');
        const parsed=framesAt(cursor+1);result[key]=parsed.frames;cursor=parsed.cursor;
      }else cursor++;
    }
    return result;
  };
  const recordEntry=(coordinate,message,request,entryMap,stackMap,index)=>{
    const key=request+':'+message,prior=entryMap.get(key);
    if(prior)prior.count++;else entryMap.set(key,{...coordinate,request,count:1});
    const frames=eventStacks(index).stack;
    if(frames.length) {
      if(mapper){frames[0]=mapper.resolve(frames[0].raw,mapper.entries[message]);noteGaps(frames,request,coordinate);}
      if((!mapper||frames[0].scope!=='unresolved')&&(frames[0].scope!=='repository'||frames[0].path!==coordinate.path||frames[0].line!==coordinate.line))throw new Error('Go source stack does not match its instrumented entry');
      const identity=JSON.stringify([request,message,frames]),existing=stackMap.get(identity);
      if(existing)existing.count++;else stackMap.set(identity,{request,source:{...coordinate},frames,count:1});
    }
  };
  for(const eventBlock of goTraceEventBlocks(decoded)) {
    lines=eventBlock;const index=0,line=lines[0];
    const clock=/\bTime=(\d+)\b/u.exec(line);
    if(!clock)throw new Error('Go runtime event lacks its clock');
    const time=BigInt(clock[1]);if(previousTime!==null&&time<previousTime)throw new Error('Go runtime event ordering is inconsistent');previousTime=time;
    if(++events>100000)throw new Error('Go request trace event bound exceeded');
    if(line.includes(' StateTransition ')&&(line.includes(' Resource=Goroutine(')||line.includes(' GoID='))) {
      const transition=/^M=\S+ P=\S+ G=(-?\d+) StateTransition Time=(\d+) Resource=Goroutine\((\d+)\) Reason="(?:[^"\\]|\\.)*" GoID=(\d+) (NotExist|Undetermined|Runnable|Running|Waiting|Syscall)->(NotExist|Undetermined|Runnable|Running|Waiting|Syscall)$/u.exec(line);
      const modern=/^M=\S+ P=\S+ G=(-?\d+) StateTransition Time=(\d+) GoID=(\d+) (NotExist|Undetermined|Runnable|Running|Waiting|Syscall)->(NotExist|Undetermined|Runnable|Running|Waiting|Syscall) Reason="(?:[^"\\]|\\.)*"$/u.exec(line);
      if(transition?transition[3]!==transition[4]:!modern)throw new Error('Unsupported Go goroutine lifecycle event');
      const [parentGoroutine,timeNs,goroutine,from,to]=transition?[transition[1],transition[2],transition[3],transition[5],transition[6]]:modern.slice(1);
      let task=taskByGoroutine.get(goroutine);
      if(from==='NotExist') {
        if(task)throw new Error('Ambiguous Go descendant goroutine identity');
        const request=active.get(parentGoroutine),parentTask=taskByGoroutine.get(parentGoroutine);
        if(request&&parentTask&&!parentTask.completed)throw new Error('Overlapping request and descendant attribution');
        const ordinal=request?.ordinal??(parentTask&&!parentTask.completed?parentTask.request:undefined);
        if(ordinal!==undefined) {
          if(tasks.length>=10000)throw new Error('Go descendant task bound exceeded');
          const creationStacks=eventStacks(index);
          if(!creationStacks.stack.length)throw new Error('Go descendant creation lacks its native parent stack');
          noteGaps([...creationStacks.stack,...creationStacks.entryStack],ordinal);
          task={request:ordinal,goroutine,parentGoroutine,created:{eventOrder:events,timeNs,stack:creationStacks.stack,entryStack:creationStacks.entryStack},completed:null,state:to,entries:new Map(),stacks:new Map()};
          tasks.push(task);taskByGoroutine.set(goroutine,task);
        }
      }else if(task) {
        if(task.completed||task.state!==from)throw new Error('Go descendant lifecycle has missing or inconsistent transitions');
        task.state=to;
        if(to==='NotExist')task.completed={eventOrder:events,timeNs};
      }
      continue;
    }
    const match=/^M=\S+ P=\S+ G=(\d+) (?:Time=\d+ )?Log .*Category="(pw\.request\.begin|pw\.request\.end|pw\.request\.error|pw\.source)" Message=("(?:[^"\\]|\\.)*")$/.exec(line);
    if(!match)continue;
    const category=match[2],message=JSON.parse(match[3]),goroutine=match[1];
    if(category!=='pw.source') {
      if(!new RegExp(`^00-${traceId}-[a-f0-9]{16}-01$`).test(message))continue;
      if(category==='pw.request.error')throw new Error('HTTP dispatcher completion tracking failed');
      if(category==='pw.request.begin') {
        if(active.has(goroutine)||taskByGoroutine.has(goroutine))throw new Error('Overlapping HTTP request markers or descendant attribution');
        const request={ordinal:requests.length,goroutine,complete:false,entries:0};requests.push(request);active.set(goroutine,request);
      }else {const request=active.get(goroutine);if(!request)throw new Error('HTTP request end without matching begin');request.complete=true;active.delete(goroutine);}
      continue;
    }
    const request=active.get(goroutine),task=taskByGoroutine.get(goroutine);
    if(!request&&!task)continue;
    if(task?.completed)throw new Error('Go source event follows descendant termination');
    const coordinate=mapper?mapper.entry(message):catalog[message];
    if(!coordinate||typeof coordinate.path!=='string'||!Number.isSafeInteger(coordinate.line)||coordinate.line<1||typeof coordinate.symbol!=='string')throw new Error('Unmapped request source event');
    if(!sources.has(coordinate.path))continue;
    if(request) {request.entries++;recordEntry(coordinate,message,request.ordinal,observed,stacks,index);}
    else recordEntry(coordinate,message,task.request,task.entries,task.stacks,index);
  }
  if(active.size||!requests.length||requests.some(r=>!r.complete))throw new Error('Incomplete HTTP request trace');
  const spawnedWork={kind:'GoRequestSpawnedWork',version:mapper?2:1,...(mapper?{sourceCoordinates:goPhysicalSourceCoordinates}:{}),scope:'observed-request-descendants',exhaustive:false,causalCompleteness:false,requestAssociation:'creator-request-not-exclusive-causality',executionScope:'goroutine-lifetime-after-observed-birth',attribution:'native-goroutine-creation',snapshot:'trace-end',tasks:tasks.map(task=>({request:task.request,goroutine:task.goroutine,parentGoroutine:task.parentGoroutine,created:task.created,completed:task.completed,status:task.completed?'completed':'pending-at-snapshot',executed:[...task.entries.values()],observedStacks:[...task.stacks.values()]})),pending:tasks.filter(task=>!task.completed).map(task=>task.goroutine)};
  return {kind:'GoRequestSourceTrace',version:mapper?2:1,...(mapper?{sourceCoordinates:goPhysicalSourceCoordinates,sourceDigests:mapper.sourceDigests(),catalogDigest:mapper.catalogDigest,sourceInventoryDigest:mapper.sourceInventoryDigest,coordinateGaps:[...coordinateGaps.values()]}:{}),scope:'http-request-goroutine-entries',causalCompleteness:false,nativeParity:'requires-independent-native-observation',traceId,sessionId,revision,image,requestDigest,compiler,rawDigest,instrumentationDigest:goTraceInstrumentationDigest,requests,executed:[...observed.values()],observedStacks:[...stacks.values()],stackCompleteness:'observed-entries-only',spawnedWork};
}

export async function collectGoRequestTrace({backend,session,sourceFiles,traceId,requestDigest,compiler,signal,onSourceCatalog}) {
  if(onSourceCatalog!==undefined&&typeof onSourceCatalog!=='function')throw Error('Invalid internal Go source catalog receiver');
  const name=session.receipt.name;
  if(name!==`pw-service-${session.id}`)throw new Error('Invalid owned trace session');
  const inspection=(await readDockerInspect(backend,['inspect',name],{signal}))[0];
  if(inspection?.Image!==session.receipt.image||inspection?.Config?.Labels?.['dev.worlds.assurance-service']!==session.id||inspection.Config.Labels['dev.worlds.go-trace']!==goTraceInstrumentationDigest)throw new Error('Go trace cell identity mismatch');
  await assertGoObservationArtifactsUnchanged({backend,session,signal});
  const decoderCompiler=(await backend.run(['exec',name,'cat','/pw-trace-decoder-version'],{signal})).trim();
  const recordedDecoderHash=(await backend.run(['exec',name,'cat','/pw-trace-decoder-sha256'],{signal})).trim();
  const decoderHash=(await backend.run(['exec',name,'sha256sum','/pw-trace'],{signal})).split(/\s/)[0];
  const applicationVersion=/^go version go1\.(\d+)(?:\.\d+)? /.exec(compiler), decoderVersion=/^go version go1\.(\d+)(?:\.\d+)? /.exec(decoderCompiler);
  if(!applicationVersion||!decoderVersion||!Number.isSafeInteger(Number(applicationVersion[1]))||Number(applicationVersion[1])<20||!Number.isSafeInteger(Number(decoderVersion[1]))||Number(decoderVersion[1])<20||!/^\w+\/\w+$/.test(compiler.split(' ').at(-1))||decoderCompiler.split(' ').at(-1)!==compiler.split(' ').at(-1)||!/^([a-f0-9]{64})$/.test(decoderHash)||recordedDecoderHash!==decoderHash)throw new Error('Go trace decoder identity differs from the recorded image-layer build');
  const legacy=Number(applicationVersion[1])<22;
  if(legacy?decoderVersion[1]!==legacyTraceDecoderVersion.split('.')[1]:decoderCompiler!==compiler)throw new Error('Go trace decoder does not satisfy the declared application compatibility policy');
  const decoded=await backend.run(['exec',name,'/pw-trace-events'],{signal,maxBuffer:8*1024*1024,timeout:15000});
  const catalog=JSON.parse(await backend.run(['exec',name,'cat','/pw-trace-catalog.json'],{signal,maxBuffer:8*1024*1024}));
  const hash=(await backend.run(['exec',name,'sha256sum','/tmp/pw-go-coverage/request.trace'],{signal})).split(/\s/)[0];
  await assertGoObservationArtifactsUnchanged({backend,session,signal});
  const trace={...deriveGoRequestTrace({decoded,catalog,sourceFiles,traceId,requestDigest,compiler,sessionId:session.id,revision:session.receipt.revision,image:session.receipt.image,rawDigest:'sha256:'+hash}),traceDecoder:{policy:traceDecoderPolicy,selection:legacy?'legacy-compatible':'application',compiler:decoderCompiler,binaryDigest:'sha256:'+decoderHash}};
  if(onSourceCatalog)await onSourceCatalog(createGoSourceCatalogEvidence(catalog,trace));
  return trace;
}

/** Host-observed image-layer consistency, not adversarial trace attestation.
 * Normal scratch/state writes remain allowed. Check around artifact reads so
 * a writable application cannot ordinarily replace owned facts or the tools
 * reading them and have those bytes attributed to the build image. */
export async function assertGoObservationArtifactsUnchanged({backend,session,signal}) {
  const name=session?.receipt?.name;
  const staticReader=session?.receipt?.kind==='GoCompilerEvidenceSession'&&/^[a-f0-9-]{36}$/.test(session?.id??'')&&name===`pw-assurance-go-evidence-${session.id}`;
  const ownedName=session?.receipt?.kind==='GoCompilerEvidenceSession'?staticReader:name===`pw-service-${session?.id}`;
  if(!ownedName||!/^sha256:[a-f0-9]{64}$/.test(session?.receipt?.image??''))throw new Error('Invalid owned Go observation session');
  const inspection=(await readDockerInspect(backend,['inspect',name],{signal,maxBuffer:256*1024,timeout:10000}))[0];
  if(inspection?.Image!==session.receipt.image||inspection?.Config?.Labels?.['dev.worlds.assurance-service']!==session.id)throw new Error('Go observation image/session identity mismatch');
  for(const mount of inspection.Mounts??[]) {
    const destination=mount.Destination;
    if(typeof destination!=='string'||destination==='/'||protectsGoObservationPath(destination)||observationSystemPaths.some(root=>root.startsWith(destination.replace(/\/$/u,'')+'/')))throw new Error('A mount obscures protected Go observation artifacts');
  }
  // By immutable ID; transport failures only are re-read, bounded. A complete
  // diff naming a protected artifact still fails at once below.
  const diff=await readOwnedContainerDiff(backend,{id:inspection.Id,names:[name],signal,current:async()=>(await readDockerInspect(backend,['inspect',inspection.Id],{signal,maxBuffer:256*1024,timeout:10000}))[0]});
  for(const line of diff.split('\n').filter(Boolean)) {
    const entry=/^[ACD] (\/[^\0\r\n]*)$/u.exec(line);
    if(!entry||entry[1].split('/').includes('..'))throw new Error('Invalid Go observation image-layer difference');
    if(protectsGoObservationPath(entry[1]))throw new Error('Protected Go observation artifact changed after image creation');
  }
  return inspection;
}

/** Possible writes through reference-bearing inputs. Absence of a partial
 * write witness is never read-only evidence. Only a current admitted complete
 * none/read-only certificate excludes a call from this conservative relation. */
export function deriveGoInputCallWrites(bindings,effects){
  if(!bindings)return [];
  const registry=registryForGoEffects(effects?.kind==='GoCombinedEffectView'||effects?.version===2&&effects.policy==='go-input-effects-v2'||effects?.version===3&&effects.policy==='go-input-effects-v3'?effects:undefined);
  const writes=new Map();
  for(const site of bindings.sites){
    const effect=registry.target(site.target)?.record;
    if(effect?.status==='verified'&&['none','input-read-only'].includes(effect.nonlocalState)&&effect.inputWrites?.writes.length===0)continue;
    for(const input of goBindingActualInputs(site)){
      if(input.storage!=='reference-bearing')continue;
      for(const variable of input.packageRoots){
        const key=JSON.stringify([site.owner,site.path,site.startOffset,site.endOffset,variable]);
        writes.set(key,{owner:site.owner,variable,path:site.path,line:site.line,column:site.column,startOffset:site.startOffset,endOffset:site.endOffset});
      }
    }
  }
  return [...writes].sort(([a],[b])=>Buffer.compare(Buffer.from(a),Buffer.from(b))).map(([,value])=>value);
}

/** Project compiler-resolved calls from observed root entries. Unresolved
 * interface/function-value dispatch and external callees stay explicit. This
 * projection is evidence for Resolve, never a causal-completeness certificate.
 * Prior initialization selection only schedules current body-verified evidence;
 * it does not supply proof authority from an earlier acquisition. */
export async function collectGoCompilerCalls(options){let phase='entry';try{return await collectGoCompilerCallsHeld({...options,setDiagnosticPhase:value=>{phase=value;}});}catch(error){try{markCompilerFailure(error,goDeclarationIdentityFailureCondition(error)??phase);}catch{}throw error;}}
async function collectGoCompilerCallsHeld({backend,session,sourceTrace,sourcePath,signal,initializationPriorSelection=[],initializationPriorSelectionLoader,initializationDemand,carrierDemand,evaluationDemand,onEvaluationDemandReceipt,onCarrierDemandReceipt,onCompilerSupplementIndex,setDiagnosticPhase}) {
  if(onCompilerSupplementIndex!==undefined&&typeof onCompilerSupplementIndex!=='function')throw Error('Invalid compiler supplement index callback');
  setDiagnosticPhase('artifact-integrity');
  const inspection=await assertGoObservationArtifactsUnchanged({backend,session,signal});
  setDiagnosticPhase('facts-read');
  // This is the complete native inventory, not the final projection. The
  // latter is narrowed and, when necessary, carried through authenticated
  // 512 KiB pages. Keep both paths on the same 16 MiB contract.
  const raw=await backend.run(['exec',session.receipt.name,'cat','/pw-go-compiler-facts.json'],{signal,maxBuffer:goCompilerProjectionTransportBytes});
  setDiagnosticPhase('facts-parse');
  let facts=JSON.parse(raw);
  setDiagnosticPhase('source-files');
  const sourceFiles=await readGoCompilerSourceFiles({backend,session,capability:inspection.Config.Labels['dev.worlds.go-compiler-source-files'],signal});
  setDiagnosticPhase('instantiation-sidecar');
  const instantiatedCapability=inspection.Config.Labels['dev.worlds.go-instantiated-effects'];
  if(instantiatedCapability!==undefined){if(instantiatedCapability!=='1')throw Error('Unsupported Go instantiated effects capability');const sidecar=await backend.run(['exec',session.receipt.name,'cat','/pw-go-instantiated-effects.json'],{signal,maxBuffer:12582912});facts=mergeGoInstantiationSidecar(facts,JSON.parse(sidecar));}
  setDiagnosticPhase('source-parity');
  if(facts.kind!=='GoCompilerSourceFacts'||![1,2,3,4].includes(facts.version)||facts.causalCompleteness!==false||!sourceTrace.compiler.startsWith(`go version ${facts.compiler} `)||!Array.isArray(facts.symbols)||!Array.isArray(facts.calls)||!Array.isArray(facts.gaps))throw new Error('Compiler call facts do not match the observed toolchain');
  const coordinateCapability=inspection.Config.Labels['dev.worlds.go-source-coordinates'];
  const physical=coordinateCapability==='1';
  if((coordinateCapability!==undefined&&!physical)||(physical?(!isGoPhysicalSourceCoordinates(facts.sourceCoordinates)||sourceTrace.version!==2||!isGoPhysicalSourceCoordinates(sourceTrace.sourceCoordinates)):facts.sourceCoordinates!==undefined||sourceTrace.version===2))throw Error('Go static/runtime source coordinate capability differs');
  if(physical&&sourceTrace.sourceInventoryDigest!==goSourceInventoryDigest(facts.sourceDigests))throw Error('Go runtime catalog omits or changes selected compiler sources');
  if(physical){for(const [path,digest] of Object.entries(sourceTrace.sourceDigests??{}))if(facts.sourceDigests?.[path]!==digest)throw Error('Go runtime source map differs from native source bytes');}
  const argumentCopiesNative=readGoArgumentCopies(facts,inspection.Config.Labels['dev.worlds.go-argument-copies']);
  if(initializationDemand!==undefined&&(!initializationDemand||typeof initializationDemand!=='object'||Array.isArray(initializationDemand)||Object.keys(initializationDemand).some(key=>!['units','priorUnits','workAllowance','startupPackages'].includes(key))))throw Error('Invalid internal initialization demand descriptor');
  const normalizedInitializationDemand=initializationDemand===undefined?undefined:normalizeGoInitializationDemand({...initializationDemand,revision:sourceTrace.revision,target:facts.target});
  const inventoryDigest='sha256:'+createHash('sha256').update(raw).digest('hex');
  setDiagnosticPhase('dependency-read');
  const dependencyRaw=await backend.run(['exec',session.receipt.name,'cat','/pw-go-dependency-facts.json'],{signal,maxBuffer:8*1024*1024});
  const declarationIdentityEligible=JSON.parse(dependencyRaw).buildIdentityScope==='complete-original-source-build-v2';
  setDiagnosticPhase('repository-effects');
  const sourceCapability=inspection.Config.Labels['dev.worlds.go-repository-effects'];
  let repositoryNative,repositoryRaw,repositoryAdmitted,admittedReferences,initializationNative;
  if(sourceCapability!==undefined){
    if(sourceCapability!=='1'||facts.version!==4)throw new Error('Unsupported repository effect image capability');
    repositoryRaw=await backend.run(['exec',session.receipt.name,'cat','/pw-go-repository-effects.json'],{signal,maxBuffer:8*1024*1024});
    repositoryNative=readGoRepositoryEffects(repositoryRaw,{facts,compilerFactsDigest:inventoryDigest,dependencyRaw,policyDigest:goEffectsPolicyDigest,adapterDigest:goRepositoryAdapterDigest});
  }
  setDiagnosticPhase('initialization');
  const initializationCapability=inspection.Config.Labels['dev.worlds.go-dependency-initialization'];
  if(initializationCapability!==undefined){
    if(!['1','2','3','4'].includes(initializationCapability)||!repositoryNative||facts.version!==4)throw new Error('Unsupported dependency initialization image capability');
    let adapterDigest=goInitializationAdapterDigest;
    if(['1','2','3'].includes(initializationCapability)){
      const authority=initializationCapability==='1'?legacyInitializationAuthority:initializationCapability==='2'?legacyInitializationReadAuthority:legacyInitializationImportedReadAuthority;
      const acquisitionDigest='sha256:'+createHash('sha256').update(dependencySource).digest('hex');
      if(acquisitionDigest!==authority.acquisitionDigest||goEffectsPolicyDigest!==authority.policyDigest)throw new Error('Legacy initialization collector is incompatible with the current acquisition policy');
      adapterDigest=authority.adapterDigest;
    }
    const initializationRaw=await backend.run(['exec',session.receipt.name,'cat','/pw-go-dependency-initialization.json'],{signal,maxBuffer:8*1024*1024});
    initializationNative=readGoDependencyInitialization(initializationRaw,{facts,compilerFactsDigest:inventoryDigest,dependencyRaw,repositoryNative,policyDigest:goEffectsPolicyDigest,adapterDigest,version:Number(initializationCapability),initializationDemand:normalizedInitializationDemand,startupPolicyDigest:goStartupPolicyDigest});
  }
  if(physical&&(!repositoryNative||!assertGoCoordinateParity(facts,JSON.parse(dependencyRaw).effects,repositoryNative,...(initializationNative?[initializationNative]:[]))))throw Error('Physical coordinate projection lacks matching effect authority');
  assertGoInitializationDemandBinding(normalizedInitializationDemand,initializationNative?.calleeEffects?.request,inspection.Config.Labels['dev.worlds.go-initialization-demand']);
  setDiagnosticPhase('evaluation-provenance');
  const evaluationNative=readGoEvaluationProvenance(facts,{capability:inspection.Config.Labels['dev.worlds.go-evaluation-provenance'],policyDigest:goEvaluationPolicyDigest,dependency:JSON.parse(dependencyRaw),repository:repositoryNative});
  setDiagnosticPhase('carrier-flow');
  const carrierNative=readGoCarrierFlow(facts,{capability:inspection.Config.Labels['dev.worlds.go-carrier-flow'],policyDigest:goCarrierPolicyDigest,dependency:JSON.parse(dependencyRaw),repository:repositoryNative});
  if(evaluationDemand!==undefined&&evaluationDemand.request?.revision!==sourceTrace.revision)throw Error('Evaluation request revision differs');
  assertGoEvaluationDemandBinding(evaluationDemand,{facts,dependency:JSON.parse(dependencyRaw),repository:repositoryNative,imageLabel:inspection.Config.Labels['dev.worlds.go-evaluation-demand']});
  if(evaluationDemand&&onEvaluationDemandReceipt)onEvaluationDemandReceipt({version:evaluationDemand.request.version,request:evaluationDemand.request,digest:evaluationDemand.digest,receipt:facts.evaluationDemand,...(evaluationDemand.request.version>=2?{summaryReceipts:goEvaluationSummaryDemandReceipts(evaluationDemand,{facts,dependency:JSON.parse(dependencyRaw),repository:repositoryNative}),nativeInventories:{compiler:inventoryDigest,dependency:'sha256:'+createHash('sha256').update(dependencyRaw).digest('hex'),repository:'sha256:'+createHash('sha256').update(repositoryRaw).digest('hex')}}:{})});
  if(carrierDemand!==undefined&&carrierDemand.request?.revision!==sourceTrace.revision)throw Error('Carrier request revision differs');
  assertGoCarrierDemandBinding(carrierDemand,{facts,dependency:JSON.parse(dependencyRaw),repository:repositoryNative,imageLabel:inspection.Config.Labels['dev.worlds.go-carrier-demand']});
  if(carrierDemand&&onCarrierDemandReceipt)onCarrierDemandReceipt({version:1,request:carrierDemand.request,digest:carrierDemand.digest,receipts:[facts.carrierDemand,JSON.parse(dependencyRaw).effects.carrierDemand,repositoryNative.carrierDemand]});
  const carrierCandidates=goCarrierWriterCandidates(carrierNative,facts);
  if(initializationPriorSelectionLoader!==undefined){if(typeof initializationPriorSelectionLoader!=='function')throw Error('Invalid internal initialization selection loader');initializationPriorSelection=await initializationPriorSelectionLoader({capabilityVersion:initializationNative?.calleeEffects?.version??null,currentUnits:(initializationNative?.calleeEffects?.refinements??[]).map(({package:pkg,initializer,bodyDigest})=>({package:pkg,initializer,bodyDigest})),sourceCoordinates:facts.sourceCoordinates},signal);}
  let admittedFunctionIds,admitted,dependencyAdmitted,inputCallWrites=[];
  if(facts.version>=2){
    if(facts.version===2&&(facts.callBindings?.kind!=='GoCallBindings'||facts.callBindings.version!==1||facts.callBindings.complete!==false||!Array.isArray(facts.callBindings.sites)))throw new Error('Compiler v2 lacks typed input bindings');
    if(facts.version>=3&&facts.callBindings!==undefined)throw new Error('Sharded compiler facts cannot mix inline bindings');
    const nativeInventory=JSON.parse(dependencyRaw);
    if(nativeInventory.effects?.version!==(facts.version===4?3:2)||nativeInventory.effects.policy!==(facts.version===4?'go-input-effects-v3':'go-input-effects-v2'))throw new Error('Compiler bindings require matching effect capabilities');
    // This planning-only projection supplies dependency closure while shard
    // selection determines which repository roots are reachable. It never
    // crosses the evidence boundary: the emitted dependency inventory below
    // is rebuilt from the converged selected repository roots only.
    dependencyAdmitted=projectGoDependencyEffects(nativeInventory,[...facts.calls,...(repositoryNative?repositoryDependencyAuditCalls(repositoryNative):[])],inventoryDigest);
    admittedFunctionIds=new Set(dependencyAdmitted.functions.map(item=>item.id));
    if(repositoryNative){
      repositoryAdmitted=projectGoRepositoryEffects(repositoryNative,dependencyAdmitted,facts.calls.filter(call=>call.kind==='direct').map(call=>call.target));
      admittedReferences=admittedGoEffectReferences(dependencyAdmitted,repositoryAdmitted);
    }
    admitted=combineGoEffects(dependencyAdmitted,repositoryAdmitted);
    if(facts.version===2)inputCallWrites=deriveGoInputCallWrites(facts.callBindings,admitted);
  }else if(facts.callBindings!==undefined)throw new Error('Legacy compiler facts cannot carry typed input bindings');
  setDiagnosticPhase('bindings');
  const symbols=new Map(facts.symbols.map(symbol=>[symbol.id,symbol]));
  if(physical){const entries=facts.symbols.filter(symbol=>symbol.sourceKind!=='package-initializer').map(symbol=>symbol.entryId);if(entries.some(id=>typeof id!=='string'||!/^[a-f0-9]{64}$/u.test(id))||new Set(entries).size!==entries.length)throw Error('Physical compiler symbols lack unique entry tokens');}
  if(symbols.size!==facts.symbols.length)throw new Error('Compiler callable identities are ambiguous');
      setDiagnosticPhase('binding-coordinate-index');
  const symbolsByCoordinate=new Map();
  for(const symbol of facts.symbols.filter(symbol=>symbol.sourceKind!=='package-initializer')){const key=JSON.stringify([symbol.path,symbol.startLine]),values=symbolsByCoordinate.get(key)??[];values.push(symbol);symbolsByCoordinate.set(key,values);}
  const entrySymbols=entry=>(symbolsByCoordinate.get(JSON.stringify([entry.path,entry.line]))??[]).filter(symbol=>!physical||symbol.entryId===entry.entryId);
  const acquisitionGaps=[...facts.gaps];
  if(facts.instantiatedEffects&&!declarationIdentityEligible)acquisitionGaps.push({Package:sourcePath,Reason:'Instantiated effects require complete original build identity'});
  if(facts.literalCallables&&!declarationIdentityEligible)acquisitionGaps.push({Package:sourcePath,Reason:'Literal callable authority requires complete original build identity'});
  // Supplements add optional native-flow detail. They deliberately require the
  // same complete original-build archive as declaration identities; without it
  // the independently authenticated call projection remains useful, while the
  // unavailable frontier is explicit rather than being fabricated or fatal.
  if(!declarationIdentityEligible&&(evaluationNative||carrierNative||argumentCopiesNative))acquisitionGaps.push({Package:sourcePath,Reason:'Compiler supplements require complete original build identity'});
  if(physical){const missing=new Set();for(const entry of [...sourceTrace.executed,...(sourceTrace.spawnedWork?.tasks??[]).flatMap(task=>task.executed)])if(entrySymbols(entry).length!==1){const key=entry.path+':'+entry.entryId;if(!missing.has(key)){missing.add(key);acquisitionGaps.push({Package:entry.path,Reason:'Observed entry lacks unique physical compiler authority: '+entry.entryId});}}}
  const spawnedRoots=(sourceTrace.spawnedWork?.tasks??[]).flatMap(task=>task.executed.flatMap(entry=>entrySymbols(entry).map(symbol=>{const parent=task.created.stack.find(frame=>frame.scope==='repository');return {taskGoroutine:task.goroutine,request:task.request,root:symbol.id,...(parent?{parentSource:{path:parent.path,line:parent.line}}:{})};})));
  const roots=[...new Set(sourceTrace.executed.filter(entry=>entry.path===sourcePath).flatMap(entry=>entrySymbols(entry).map(symbol=>symbol.id)))].sort();
  const callsByOwner=new Map();for(const call of facts.calls){const calls=callsByOwner.get(call.owner)??[];calls.push(call);callsByOwner.set(call.owner,calls);}
      setDiagnosticPhase('binding-observed-calls');
  const observations=deriveGoObservedCalls(facts.symbols.filter(symbol=>symbol.sourceKind!=='package-initializer'),facts.calls,[...(sourceTrace.observedStacks??[]),...(sourceTrace.spawnedWork?.tasks??[]).flatMap(task=>task.observedStacks)]);
  const observedByOwner=new Map();for(const call of observations){const entries=observedByOwner.get(call.owner)??[];entries.push(call);observedByOwner.set(call.owner,entries);}
  const initializationRoots=facts.directState?.packages.flatMap(pkg=>[...pkg.zeroInitializers,...pkg.variableInitializers.map(entry=>entry.owner),...pkg.functionInitializers])??[];
  if(facts.version===3||facts.version===4){
      setDiagnosticPhase('binding-reader');
    const reader=createGoBindingShardReader({facts,signal,read:(descriptors,{signal:readSignal})=>backend.run(['exec',session.receipt.name,'cat',...descriptors.map(item=>'/pw-go-binding-shards/'+item.digest.slice(7)+'.json')],{signal:readSignal,maxBuffer:descriptors.reduce((sum,item)=>sum+item.bytes,0)+256,timeout:15000})});
    // A smaller retry reuses this request's bounded byte cache. It cannot
    // obtain a fresh transport allowance or read every shard on overflow.
    for(let allowance=goBindingRequestBytes;;){
      setDiagnosticPhase('binding-selection');
      const selection=await selectGoBindingShards({facts,initialOwners:[...roots,...spawnedRoots.map(entry=>entry.root),...initializationRoots],observedCalls:observations,effects:admitted,deriveWrites:deriveGoInputCallWrites,carrierCandidates,reader,maxBytes:allowance,signal,nativeCompilerDigest:inventoryDigest});
      const selected=selection.selected,selectedSymbols=[...selected].sort().map(id=>symbols.get(id)),calls=facts.calls.filter(call=>selected.has(call.owner));
      if(selectedSymbols.some(symbol=>!symbol))throw new Error('Selected binding owner lacks native symbol metadata');
      setDiagnosticPhase('binding-repository-projection');
      // Instance-derived declaration priority is retained independently below.
      // It is not a call frontier: only direct calls and loaded typed sites may
      // select repository effect roots in this baseline projection. A later
      // native acquisition can add an exact nomination certificate.
      const repositoryEffects=repositoryNative?projectGoRepositoryEffects(repositoryNative,dependencyAdmitted,[...calls.filter(call=>call.kind==='direct').map(call=>call.target),...selection.allLoadedSites.map(site=>site.target)],admittedReferences,new Set(repositoryAdmitted.rootRefs.map(goEffectRefKey))):undefined;
      const directState=facts.directState?{...facts.directState,accesses:facts.directState.accesses.filter(access=>selected.has(access.owner)),...(facts.directState.aliases?{aliases:facts.directState.aliases.filter(alias=>selected.has(alias.owner))}:{}),gaps:facts.directState.gaps.filter(gap=>selected.has(gap.owner))}:undefined;
      // Retain the sealed index's variable declarations, including candidates
      // excluded by a read-only proof; Resolve audits them independently.
      const paths=[...new Set([...Object.keys(sourceTrace.sourceDigests??{}),...selectedSymbols.map(symbol=>symbol.path),...selection.allLoadedSites.map(site=>site.path),...(repositoryEffects?.repositoryPackages??[]).flatMap(pkg=>pkg.files.map(file=>file.path)),...(directState?.variables??[]).map(variable=>variable.path).filter(Boolean),...(sourceTrace.spawnedWork?.tasks??[]).flatMap(task=>[...task.created.stack,...task.created.entryStack].filter(frame=>frame.scope==='repository').map(frame=>frame.path))])].sort();
      if(paths.some(path=>typeof facts.sourceDigests[path]!=='string'))throw new Error('Sharded binding source lacks its native digest');
      const unresolvedCalls=calls.filter(call=>call.kind!=='builtin'&&(call.kind!=='direct'||!symbols.has(call.target)));
      const auditCalls=selection.allLoadedSites.filter(site=>!selected.has(site.target)).map(site=>({kind:'direct',target:site.target}));
      const instanceRoots=facts.callInstantiationIndex?goInstantiatedProjectionRoots(facts.callInstantiationIndex,facts.instantiatedEffects,Object.fromEntries(paths.map(path=>[path,facts.sourceDigests[path]])),selected,[...(facts.evaluationProvenance?.expressions??[]),...selection.allLoadedSites.map(site=>({call:{owner:site.owner},variadicPack:site.variadicPack,receiverAdjustment:site.receiverAdjustment}))],[],facts.literalCallables):null;
      // Original declaration identity rows require the complete compiler build
      // archive inventory. When that archive is unavailable, keep the
      // instantiation frontier and its explicit uncertainty, but do not claim
      // declaration authority or reject the independently valid call trace.
      const declarationPriority=repositoryNative&&instanceRoots&&declarationIdentityEligible?goInstantiatedDeclarationPriorityRoots(facts.callInstantiationIndex,new Set(instanceRoots.instanceIds),repositoryNative):new Set();
      const declarationSelection=repositoryNative&&instanceRoots&&declarationIdentityEligible?selectGoDeclarationIdentities(repositoryNative,declarationPriority,{sourceDigests:Object.fromEntries(paths.map(path=>[path,facts.sourceDigests[path]]))}):undefined;
      setDiagnosticPhase('binding-dependency-projection');
      const dependencyInventory=projectGoDependencyInventory(dependencyRaw,{compiler:facts.compiler,target:facts.target,unresolvedCalls:[...unresolvedCalls,...auditCalls,...(repositoryEffects?[...repositoryDependencyAuditCalls(repositoryEffects),...repositoryEffects.functions.map(record=>({kind:'direct',target:record.id}))]:[])],compilerFactsDigest:inventoryDigest,admittedFunctionIds,declarationRecords:declarationSelection?.records});
      setDiagnosticPhase('binding-instance-validation');
      if(facts.callInstantiationIndex)validateGoCallInstantiationIndex(facts.callInstantiationIndex,{compiler:facts.compiler,target:facts.target,buildDigest:dependencyInventory.buildDigest,sourceInventoryDigest:goSourceInventoryDigest(facts.sourceDigests),sourceDigests:facts.sourceDigests});
      setDiagnosticPhase('binding-write-parity');
      const finalEffects=combineGoEffects(dependencyInventory.effects,repositoryEffects);
      if(JSON.stringify(selection.inputCallWrites)!==JSON.stringify(deriveGoInputCallWrites(selection.bindings,finalEffects)))throw new Error('Sharded input write selection lost an admitted effect certificate');
      if(facts.version===4&&JSON.stringify(selection.resultCallWrites)!==JSON.stringify(deriveGoResultCallWrites(selection.bindings,finalEffects)))throw new Error('Sharded result write selection lost an admitted alias certificate');
      setDiagnosticPhase('binding-instance-roots');

      setDiagnosticPhase('binding-instance-projection');
      // Later bounded writer-authority acquisition can admit any owner in this
      // native shard index. Keep its instantiation *identities* available now;
      // membership alone never certifies an effect or a source body.
      const instantiationOwners=new Set([...selected,...selection.bundle.index.owners.map(owner=>owner.owner)]);
      const deferredInstanceIds=facts.callInstantiationIndex?.memberships.filter(member=>instantiationOwners.has(member.owner)).map(member=>member.instance)??[];
      let projection={kind:'GoCompilerCallProjection',version:repositoryEffects?5:facts.version,...(facts.callInstantiationIndex?{callInstantiationIndex:projectGoCallInstantiationIndex(facts.callInstantiationIndex,Object.fromEntries(paths.map(path=>[path,facts.sourceDigests[path]])),selected,[...instanceRoots.instanceIds,...deferredInstanceIds],instanceRoots.typeIds)}:{}),...(physical?{sourceCoordinates:goPhysicalSourceCoordinates}:{}),...(repositoryEffects?{repositoryEffects}:{}),scope:'typed-call-sites-only',causalCompleteness:false,executionModes:facts.executionModes,revision:sourceTrace.revision,image:sourceTrace.image,compiler:facts.compiler,requestDigest:sourceTrace.requestDigest,traceId:sourceTrace.traceId,sessionId:sourceTrace.sessionId,sourcePath,roots,spawnedRoots,callBindingShards:selection.bundle,inputCallWrites:selection.inputCallWrites,...(facts.version===4?{resultCallWrites:selection.resultCallWrites}:{}),...(directState?{directState}:{}),symbols:selectedSymbols,calls,observedCalls:observations.filter(call=>selected.has(call.owner)&&selected.has(call.target)),sourceDigests:Object.fromEntries(paths.map(path=>[path,facts.sourceDigests[path]])),inventoryDigest,unresolvedCalls,dependencyInventory,gaps:acquisitionGaps};
      setDiagnosticPhase('binding-declaration-projection');
      if(declarationSelection)projection={...projection,declarationIdentities:validateGoDeclarationIdentities(declarationSelection,projection)};
      setDiagnosticPhase('binding-instance-effects');
      if(facts.instantiatedEffects&&declarationIdentityEligible)projection={...projection,instantiatedEffects:normalizeGoInstantiatedEffects(facts.instantiatedEffects,projection)};
      setDiagnosticPhase('binding-literal-callables');
      if(facts.literalCallables&&declarationIdentityEligible){projection={...projection,literalCallables:normalizeGoLiteralCallables(facts.literalCallables,projection)};verifiedGoLiteralEvaluationDelivery(projection);}
      setDiagnosticPhase('binding-observed-groups');
      const observedCallGroups=encodeGoObservedCallGroups(projection.observedCalls);
      if(Buffer.byteLength(JSON.stringify(observedCallGroups))+8<Buffer.byteLength(JSON.stringify(projection.observedCalls))){delete projection.observedCalls;projection.observedCallGroups=observedCallGroups;}
      const baselineBytes=Buffer.byteLength(JSON.stringify(projection));
      setDiagnosticPhase('binding-initialization');
      if(initializationNative&&baselineBytes<=8*1024*1024){
        const maxBytes=Math.max(0,8*1024*1024-baselineBytes-Buffer.byteLength(',"initializationInventory":'));
        const initializationInventory=projectGoDependencyInitialization(initializationNative,{directState,dependencyEffects:dependencyInventory.effects,repositoryEffects,maxBytes,baselineBytes});
        if(initializationInventory){
          const expanded={...projection,version:6,initializationInventory};
          // Optional evidence must never force the existing binding selector
          // into a smaller retry. The unchanged baseline retains its meaning.
          if(Buffer.byteLength(JSON.stringify(expanded))<=8*1024*1024)projection=expanded;
        }
      }
      setDiagnosticPhase('binding-argument-copies');
      projection=projectGoArgumentCopies(argumentCopiesNative,projection,selection.bindings.sites);
      setDiagnosticPhase('binding-initialization-callees');
      projection=projectGoInitializationCallees(initializationNative,projection,{priorSelection:initializationPriorSelection});
      if(physical)projection={...projection,version:8,sourceCoordinates:goPhysicalSourceCoordinates};
      setDiagnosticPhase('binding-evaluation');
      if(declarationIdentityEligible&&Buffer.byteLength(JSON.stringify(projection))<=8*1024*1024)projection=projectGoEvaluationProvenance(evaluationNative,projection,selection.bindings.sites,facts.literalCallables);
      setDiagnosticPhase('binding-carrier');
      if(Buffer.byteLength(JSON.stringify(projection))<=8*1024*1024)projection=projectGoCarrierFlow(carrierNative,projection);
      setDiagnosticPhase('binding-startup');
      if(Buffer.byteLength(JSON.stringify(projection))<=8*1024*1024)projection=projectGoStartupFlow(initializationNative,projection,{sourceDigests:facts.sourceDigests,repositoryPackages:repositoryNative.repositoryPackages??[],compilerPackages:facts.directState.packages,dependencyPackages:JSON.parse(dependencyRaw).packages});
      const bytes=Buffer.byteLength(JSON.stringify(projection));
      if(bytes<=goCompilerProjectionTransportBytes){
      setDiagnosticPhase('binding-demand-publication');
        if(evaluationDemand)assertGoEvaluationDemandPublishedInstances(evaluationDemand,projection,goEvaluationSummaryDemandReceipts(evaluationDemand,{facts,dependency:JSON.parse(dependencyRaw),repository:repositoryNative}));
      setDiagnosticPhase('binding-final-integrity');
        await assertGoObservationArtifactsUnchanged({backend,session,signal});
        if(onCompilerSupplementIndex&&repositoryRaw&&declarationIdentityEligible&&(evaluationNative||carrierNative||argumentCopiesNative)){
          const indexInput={sourceFiles,instantiatedEvaluationSummaryDemandReceipts:facts.instantiatedEvaluationSummaryDemandReceipts,authenticatedAcquisition:true,compilerRaw:raw,dependencyRaw,repositoryRaw,baseline:projection,sites:selection.allLoadedSites,writerAuthority:{shards:selection.bundle.loaded},
            capabilities:{evaluation:inspection.Config.Labels['dev.worlds.go-evaluation-provenance'],carrier:inspection.Config.Labels['dev.worlds.go-carrier-flow'],argumentCopies:inspection.Config.Labels['dev.worlds.go-argument-copies']},
            policyDigests:{evaluation:goEvaluationPolicyDigest,carrier:goCarrierPolicyDigest}};
      setDiagnosticPhase('binding-supplement-index');
          let index=indexGoCompilerSupplementUnits(indexInput);
      setDiagnosticPhase('binding-supplement-prerequisites');
          if(index.requestedEvaluationSummaryKeys?.length){
            const loaded=new Map(selection.bundle.loaded.map(member=>[member.digest,member])),needed=new Set();
            for(const owner of goEvaluationPrerequisiteOwners(index).owners){const native=reader.owners.get(owner.owner);if(!native)continue;if(native.path!==owner.path||native.sourceDigest!==owner.fileDigest||facts.sourceDigests[owner.path]!==owner.fileDigest)throw Error('Evaluation prerequisite owner source differs');for(const shard of native.shards)if(!loaded.has(shard.digest))needed.add(shard.digest);}
            if(needed.size){
              const usedBytes=selection.bundle.loaded.reduce((n,member)=>n+Buffer.byteLength(member.json),0),additional=await reader.load(needed,Math.max(0,goBindingRequestBytes-usedBytes),Math.max(0,8192-selection.allLoadedSites.length));
              for(const member of additional.loaded.values())loaded.set(member.digest,{digest:member.digest,json:member.json});
              // Raw prerequisite authority remains separate from the immutable
              // selected projection and its observed entry/call membership.
              if(additional.loaded.size)index=indexGoCompilerSupplementUnits({...indexInput,writerAuthority:{shards:[...loaded.values()]}});
              await assertGoObservationArtifactsUnchanged({backend,session,signal});
            }
          }
          setDiagnosticPhase('supplement');
          await onCompilerSupplementIndex(index);
        }
        return projection;
      }
      setDiagnosticPhase('binding-byte-budget');
      if(allowance===0)throw new Error('Go source projection exceeds the bounded projection transport limit without loaded binding shards');
      allowance=Math.max(0,allowance-Math.max(256*1024,bytes-goCompilerProjectionTransportBytes+4096));
    }
  }
  setDiagnosticPhase('projection');
  const stateAccesses=new Map(),stateWriters=new Map();
  for(const access of facts.directState?.accesses??[]){const own=stateAccesses.get(access.owner)??[];own.push(access);stateAccesses.set(access.owner,own);if(['write','read-write','reachable-write','address'].includes(access.mode)){const writers=stateWriters.get(access.variable)??[];writers.push(access.owner);stateWriters.set(access.variable,writers);}}
  for(const access of inputCallWrites){const own=stateAccesses.get(access.owner)??[];own.push({...access,mode:'reachable-write'});stateAccesses.set(access.owner,own);const writers=stateWriters.get(access.variable)??[];writers.push(access.owner);stateWriters.set(access.variable,writers);}
  const stateLinks=new Map(),relatedWriters=new Map();
  for(const alias of facts.directState?.aliases??[])for(const [from,to] of [[alias.from,alias.to],[alias.to,alias.from]]){const links=stateLinks.get(from)??[];links.push(to);stateLinks.set(from,links);const writers=stateWriters.get(from)??[];writers.push(alias.owner);stateWriters.set(from,writers);}
  const writersFor=variable=>{if(relatedWriters.has(variable))return relatedWriters.get(variable);const seen=new Set(),queue=[variable],writers=new Set();while(queue.length){const id=queue.pop();if(seen.has(id))continue;seen.add(id);for(const writer of stateWriters.get(id)??[])writers.add(writer);for(const next of stateLinks.get(id)??[])queue.push(next);}const result=[...writers].sort();for(const id of seen)relatedWriters.set(id,result);return result;};
  const selected=new Set([...roots,...spawnedRoots.map(entry=>entry.root),...initializationRoots]),pending=[...selected],calls=[];
  while(pending.length){const id=pending.pop();for(const access of stateAccesses.get(id)??[])if(access.mode!=='write')for(const owner of writersFor(access.variable))if(!selected.has(owner)){selected.add(owner);pending.push(owner);}for(const call of callsByOwner.get(id)??[]){calls.push(call);if(call.kind==='direct'&&symbols.has(call.target)&&!selected.has(call.target)){selected.add(call.target);pending.push(call.target);}}for(const call of observedByOwner.get(id)??[]){if(!selected.has(call.target)){selected.add(call.target);pending.push(call.target);}}}
  const directState=facts.directState?{...facts.directState,accesses:facts.directState.accesses.filter(access=>selected.has(access.owner)),...(facts.directState.aliases?{aliases:facts.directState.aliases.filter(alias=>selected.has(alias.owner))}:{}),gaps:facts.directState.gaps.filter(gap=>selected.has(gap.owner))}:undefined;
  const callBindings=facts.version===2?{...facts.callBindings,sites:facts.callBindings.sites.filter(site=>selected.has(site.owner))}:undefined;
  inputCallWrites=inputCallWrites.filter(access=>selected.has(access.owner));
  if(directState){const variables=new Set([...directState.accesses.map(access=>access.variable),...(directState.aliases??[]).flatMap(alias=>[alias.from,alias.to]),...inputCallWrites.map(access=>access.variable),...(callBindings?.sites??[]).flatMap(site=>goBindingActualInputs(site).flatMap(input=>input.packageRoots))]);directState.variables=directState.variables.filter(variable=>variables.has(variable.id));}
  const selectedSymbols=[...selected].sort().map(id=>symbols.get(id)),paths=[...new Set([...selectedSymbols.map(symbol=>symbol.path),...(sourceTrace.spawnedWork?.tasks??[]).flatMap(task=>[...task.created.stack,...task.created.entryStack].filter(frame=>frame.scope==='repository').map(frame=>frame.path))])].sort();
  if(paths.some(path=>typeof facts.sourceDigests[path]!=='string'))throw new Error('Spawned task creation lacks its compiler source binding');
  const unresolvedCalls=calls.filter(call=>call.kind!=='builtin'&&(call.kind!=='direct'||!symbols.has(call.target)));
  const dependencyInventory=projectGoDependencyInventory(dependencyRaw,{compiler:facts.compiler,target:facts.target,unresolvedCalls,compilerFactsDigest:inventoryDigest,admittedFunctionIds});
  if(facts.version===2&&JSON.stringify(inputCallWrites)!==JSON.stringify(deriveGoInputCallWrites(callBindings,dependencyInventory.effects)))throw new Error('Input write selection lost its admitted effect certificate');
  await assertGoObservationArtifactsUnchanged({backend,session,signal});
  return {kind:'GoCompilerCallProjection',version:facts.version,scope:'typed-call-sites-only',causalCompleteness:false,executionModes:facts.executionModes,revision:sourceTrace.revision,image:sourceTrace.image,compiler:facts.compiler,requestDigest:sourceTrace.requestDigest,traceId:sourceTrace.traceId,sessionId:sourceTrace.sessionId,sourcePath,roots,spawnedRoots,...(callBindings?{callBindings,inputCallWrites}:{}),...(directState?{directState}:{}),symbols:selectedSymbols,calls,observedCalls:observations.filter(call=>selected.has(call.owner)&&selected.has(call.target)),sourceDigests:Object.fromEntries(paths.map(path=>[path,facts.sourceDigests[path]])),inventoryDigest,unresolvedCalls,dependencyInventory,gaps:acquisitionGaps};
}

/** Keep the complete native inventory in the image. Each observation receives
 * only the packages named at its unresolved call frontier. This binds exact
 * dependency bytes without pretending package inventory proves their effects. */
export function projectGoDependencyInventory(raw,{compiler,target,unresolvedCalls,compilerFactsDigest,admittedFunctionIds,declarationRecords=[]}) {
  if(typeof raw!=='string'||Buffer.byteLength(raw)>8*1024*1024)throw new Error('Dependency inventory exceeds bound');
  const inventory=JSON.parse(raw);
  if(inventory.kind!=='GoDependencyInventory'||inventory.version!==1||inventory.scope!=='selected-build-dependencies'||inventory.causalCompleteness!==false||inventory.compiler!==compiler||inventory.target!==target||!Array.isArray(inventory.packages)||!Array.isArray(inventory.repositoryPackages))throw new Error('Dependency facts differ from the selected compiler build');
  const external=new Map(inventory.packages.map(entry=>[entry.importPath,entry])),repository=new Set(inventory.repositoryPackages);
  if(external.size!==inventory.packages.length||repository.size!==inventory.repositoryPackages.length||[...repository].some(name=>external.has(name)))throw new Error('Dependency package identities are ambiguous');
  if(!Array.isArray(declarationRecords)||declarationRecords.length>512||Buffer.byteLength(JSON.stringify(declarationRecords))>1048576)throw Error('Declaration package selection exceeds bound');
  // Declaration identities can be rooted in either an external dependency or
  // the repository itself.  Retain the package identity for both domains:
  // the declaration validator needs the repository package inventory to bind
  // a physical source witness, while dependency packages still require the
  // selected-build file membership check below.  This only carries identity
  // already selected from the immutable native declaration projection; it
  // does not admit an effect or expand the call closure.
  const declarationPackages=[];
  for(const {ref,record} of declarationRecords){
    if(ref?.domain!=='dependency'&&ref?.domain!=='repository')continue;
    const p=ref.domain==='dependency'?external.get(record?.package):undefined;
    if(ref.authority!=='repository-effects'||record.domain!==ref.domain||ref.function!==record.id||!record.id.startsWith(record.package+'#')||(ref.domain==='dependency'?(!p||p.sourceDigest!==record.packageSourceDigest||!p.files.some(f=>f.path===record.path&&f.digest===record.fileDigest)):!repository.has(record.package)))throw Error('Declaration package identity differs from selected build');
    declarationPackages.push(record.package);
  }
  const names=[...new Set([...unresolvedCalls.flatMap(call=>typeof call.target==='string'&&call.target.includes('#')?[call.target.slice(0,call.target.indexOf('#'))]:[]),...declarationPackages])].sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)));
  const packages=[],repositoryPackages=[],unmappedPackages=[];
  for(const name of names) {
    const entry=external.get(name);
    if(entry){
      if(!Array.isArray(entry.files)||!Array.isArray(entry.imports)||!Array.isArray(entry.uncertainties)||!entry.uncertainties.includes('effects-not-analyzed'))throw new Error('Dependency inventory must preserve unmodeled effects');
      const digest='sha256:'+createHash('sha256').update(entry.files.map(file=>`${file.kind}\0${file.path}\0${file.digest}\n`).join('')).digest('hex');
      if(digest!==entry.sourceDigest)throw new Error('Dependency package source digest mismatch');
      packages.push(entry);
    }else if(repository.has(name))repositoryPackages.push(name);else unmappedPackages.push(name);
  }
  if(inventory.buildIdentityScope!==undefined){
    const archives=inventory.selectedPackageArchives,expected=[...external.keys(),...repository].sort();
    if(inventory.buildIdentityScope!=='complete-original-source-build-v2'||!archives||archives.kind!=='GoSelectedPackageArchives'||archives.version!==1||archives.scope!=='original-source-selected-package-archives-v1'||archives.complete!==true||!Array.isArray(archives.unresolvedInputs)||archives.unresolvedInputs.length||!Array.isArray(archives.packages)||archives.packages.length>4096||JSON.stringify(archives.packages.map(item=>item.importPath).sort())!==JSON.stringify(expected))throw new Error('Complete original source identity lacks its selected compiler archive inventory');
    for(const item of archives.packages){
      if(item.special==='unsafe'){if(item.importPath!=='unsafe'||item.exportDigest!==null)throw new Error('Invalid special compiler archive');}
      else if(item.special!==undefined||typeof item.buildId!=='string'||!item.buildId||!/^sha256:[a-f0-9]{64}$/.test(item.exportDigest??''))throw new Error('Selected compiler archive lacks immutable output bytes');
    }
  }
  return {kind:'GoDependencyProjection',version:1,scope:'selected-external-call-packages',causalCompleteness:false,compiler,target,build:inventory.build,buildDigest:inventory.buildDigest,...(inventory.buildIdentityScope?{buildIdentityScope:inventory.buildIdentityScope}:{}),effects:projectGoDependencyEffects(inventory,unresolvedCalls,compilerFactsDigest,admittedFunctionIds),inventoryDigest:'sha256:'+createHash('sha256').update(raw).digest('hex'),packages,repositoryPackages,unmappedPackages,transitiveEffects:'not-analyzed'};
}
