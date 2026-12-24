import {createHash} from 'node:crypto';
import {normalizeGoInitializationDemand,GO_INITIALIZATION_WORK_CEILING} from '@thewrkr/worlds-worker/go/go-initialization-demand';

const maximumUnits=4096,maximumBytes=2097152,maximumVisits=131072;
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const key=unit=>JSON.stringify([unit.package,unit.initializer]);
const ordered=(a,b)=>compare(a.package,b.package)||compare(a.initializer,b.initializer);
const keyDigest=value=>createHash('sha256').update(key(value)).digest('hex');
const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
const descriptor=value=>({package:value.package,initializer:value.initializer,bodyDigest:value.bodyDigest});
const authority=(identity,target)=>JSON.stringify([identity.revision,target,identity.sourceInventoryDigest,identity.buildDigest,identity.policyDigest,identity.adapterDigest,identity.sourceCoordinates]);

/** Pure advisory scheduling over newest-first, authenticated retained envelopes.
 * Call observe only from the selection store's authenticated visitor. No retained
 * certificate is installed in the current proof: native acquisition revalidates
 * every prior and requested body. Missing history never establishes completion.
 */
export function createGoInitializationDemandPlanner({revision,target,workAllowance=GO_INITIALIZATION_WORK_CEILING,batchSize=32,expectedStartupPolicyDigest}={}){
  if(expectedStartupPolicyDigest!==undefined&&!hash(expectedStartupPolicyDigest))throw Error('Invalid startup policy expectation');
  if(typeof revision!=='string'||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision)||!Number.isSafeInteger(workAllowance)||workAllowance<1||workAllowance>GO_INITIALIZATION_WORK_CEILING||!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>maximumUnits)throw Error('Invalid initialization planner options');
  const units=new Map(),newestVerified=new Map(),startupCandidates=new Map(),startupAttempts=new Map();let selectedAuthority,selectedTarget,seenRecords=0,matchingRecords=0,ignoredRecords=0,visits=0,descriptorBytes=0,failure,latestExhausted=false,auditOmissions=0,packageOmissions=0,finished=false;
  const admit=value=>{
    if(typeof value.package!=='string'||typeof value.initializer!=='string'||!hash(value.bodyDigest))throw Error('Invalid retained initializer descriptor');
    const id=key(value),prior=units.get(id);
    if(prior){if(prior.unit.bodyDigest!==value.bodyDigest)throw Error('Conflicting retained initializer bodies');return prior;}
    const unit=descriptor(value),bytes=Buffer.byteLength(JSON.stringify(unit))+1;
    if(units.size===maximumUnits||descriptorBytes+bytes>maximumBytes)throw Error('Retained initialization candidate bound');
    descriptorBytes+=bytes;const row={unit,unknown:false,prior:false,outcome:undefined,singleCeilingFailure:false,retryLatest:false};units.set(id,row);return row;
  };
  const visit=()=>{if(++visits>maximumVisits)throw Error('Retained initialization scan bound');};
  return {
    observe({evidence,selection}){
      if(finished)throw Error('Initialization planner already finished');
      try{
        if(++seenRecords>8)throw Error('Retained initialization record bound');
        const identity=selection?.identity,inventory=evidence?.compilerCalls?.initializationInventory?.inventory,cap=inventory?.calleeEffects;
        if(identity?.revision!==revision){ignoredRecords++;return;}
        if(inventory?.version!==4||![1,2,3].includes(cap?.version)||!Array.isArray(inventory.packages)||!Array.isArray(selection.units)||!['sourceInventoryDigest','buildDigest','policyDigest','adapterDigest'].every(name=>hash(identity[name])))throw Error('Invalid retained initialization authority');
        if(target!==undefined&&inventory.target!==target)throw Error('Retained initialization target differs');
        const currentAuthority=authority(identity,inventory.target);
        if(selectedAuthority===undefined){selectedAuthority=currentAuthority;selectedTarget=inventory.target;}
        if(currentAuthority!==selectedAuthority){ignoredRecords++;return;}
        const latest=matchingRecords++===0;
        const work=cap.accounting?.work;
        const demandRows=cap.version===3?cap.demandOutcomes:[];
        if(!Array.isArray(demandRows))throw Error('Invalid retained demand outcomes');
        if(latest)latestExhausted=cap.version===3&&demandRows.some(row=>['budget-unattempted','budget-incomplete'].includes(row.outcome));
        auditOmissions+=(cap.accounting?.omittedInitializerAuditCount??0)+(cap.selection?.projectionOmittedInitializerOutcomeCount??0)+(cap.omittedDemandOutcomeCount??0)+(cap.selection?.projectionOmittedDemandOutcomeCount??0);
        packageOmissions+=inventory.omittedPackageCount??0;
        // Only node-committed compact history suppresses startup acquisition.
        // Legacy full payloads without that commitment are reacquired once;
        // their absence never establishes complete startup coverage.
        if(latest)for(const pkg of inventory.packages){
          visit();if(pkg.inventoryStatus!=='complete'||!hash(pkg.receipt?.sourceDigest)||!pkg.initializers?.length)continue;
          if(startupCandidates.size>=4096)throw Error('Retained startup package bound');
          startupCandidates.set(pkg.package,pkg.receipt.sourceDigest);
        }
        // Repository package nomination uses the already admitted C selected
        // file universe. This digest is only a scheduling key; the next native
        // acquisition must independently construct and verify its v2 receipt.
        if(latest){const facts=evidence.compilerCalls;for(const pkg of facts.directState?.packages??[]){
          visit();const prefix=pkg.package+'#',suffix=':package-init',paths=[];
          for(const owner of pkg.zeroInitializers??[]){visit();if(!owner.startsWith(prefix)||!owner.endsWith(suffix))throw Error('Invalid retained repository startup owner');const file=owner.slice(prefix.length,-suffix.length);if(!hash(facts.sourceDigests?.[file]))throw Error('Repository startup source digest unavailable');paths.push(file);}
          paths.sort(compare);if(!paths.length)continue;if(new Set(paths).size!==paths.length)throw Error('Duplicate repository startup source');
          const sourceDigest='sha256:'+createHash('sha256').update(paths.map(file=>`go\0${file}\0${facts.sourceDigests[file]}\n`).join('')).digest('hex');
          if(startupCandidates.has(pkg.package)&&startupCandidates.get(pkg.package)!==sourceDigest)throw Error('Conflicting repository startup package identity');if(startupCandidates.size>=4096&&!startupCandidates.has(pkg.package))throw Error('Retained startup package bound');startupCandidates.set(pkg.package,sourceDigest);
        }}
        // Retain only compact descriptors, never the payload or its function DAG.
        for(const pkg of inventory.packages)for(const init of pkg.initializers){
          visit();if(init.kind!=='variable')continue;
          const unit={package:pkg.package,initializer:init.id,bodyDigest:init.bodyDigest};
          if(latest&&init.evaluation.status==='verified'){
            if(newestVerified.size===16384)throw Error('Retained verified initializer bound');
            newestVerified.set(keyDigest(unit),unit.bodyDigest);continue;
          }
          if(init.evaluation.status!=='unknown')continue;
          const verifiedBody=newestVerified.get(keyDigest(unit));
          if(verifiedBody!==undefined){if(verifiedBody!==unit.bodyDigest)throw Error('Conflicting retained initializer bodies');continue;}
          const row=admit(unit);
          if(init.evaluation.status==='unknown')row.unknown=true;
        }
        for(const unit of selection.units){visit();admit(unit).prior=true;}
        // Newest matching outcome wins. A trimmed row stays unknown, not
        // unsupported. Historical singleton ceiling failures remain deferred.
        for(const rows of [demandRows,cap.accounting?.initializerOutcomes??[]])for(const outcome of rows){
          visit();const row=units.get(key(outcome));if(!row||row.unit.bodyDigest!==outcome.bodyDigest)continue;
          if(row.outcome===undefined)row.outcome=outcome.outcome;
          const budget=['budget-unattempted','budget-incomplete'].includes(outcome.outcome);
          if(latest&&budget)row.retryLatest=true;
          if(budget&&cap.version===3&&cap.request.requestedUnitCount===1&&cap.request.workAllowance===GO_INITIALIZATION_WORK_CEILING)row.singleCeilingFailure=true;
          if(outcome.outcome==='native-delivery-omitted'&&cap.version===3&&cap.request.requestedUnitCount===1)row.singleCeilingFailure=true;
        }
        // Work counters are descriptive, never an additional proof premise.
        if(work&&(!Number.isSafeInteger(work.totalNodes)||work.totalNodes<0))throw Error('Invalid retained work accounting');
      }catch(error){failure=error.message;throw error;}
    },
    observeStartupAttempts({startupAttempts:index}){
      if(finished)throw Error('Initialization planner already finished');
      if(!index||index.kind!=='GoStartupAttemptIndex'||index.version!==1||!Array.isArray(index.attempts))throw Error('Invalid committed startup metadata');
      if(index.revision!==revision)return;
      const currentAuthority=JSON.stringify([index.revision,index.target,index.sourceInventoryDigest,index.buildDigest,index.initializationPolicyDigest,index.initializationAdapterDigest,undefined]);
      // Source coordinates are already fixed by the admitted full inventory;
      // compact commitments independently bind the same remaining identity.
      if(!selectedAuthority||JSON.stringify(JSON.parse(selectedAuthority).slice(0,6))!==JSON.stringify(JSON.parse(currentAuthority).slice(0,6)))return;
      for(const row of index.attempts){
        visit();if(expectedStartupPolicyDigest===undefined||row.startupPolicyDigest!==expectedStartupPolicyDigest)continue;
        const prior=startupAttempts.get(row.package);
        if(prior&&prior.sourceDigest!==row.sourceDigest)throw Error('Conflicting committed startup source');
        if(startupAttempts.size>=4096&&!prior)throw Error('Committed startup package bound');
        // A delivered attempt wins over an omitted retry. Neither outcome is
        // proof of semantic completeness; it only prevents unchanged work.
        if(!prior||row.outcome==='delivered'&&prior.outcome!=='delivered')startupAttempts.set(row.package,{sourceDigest:row.sourceDigest,outcome:row.outcome,workAllowance:row.workAllowance,requestedPackageCount:row.requestedPackageCount});
      }
    },
    finish(visitorOutcome={status:'loaded'}){
      if(finished)throw Error('Initialization planner already finished');finished=true;
      const base={complete:false,examinedRecords:seenRecords,matchingRecords,ignoredRecords,visitedInitializersAndOutcomes:visits,retainedDescriptorBytes:descriptorBytes,newestVerifiedUnits:newestVerified.size,auditOmissions,packageOmissions,auditHistoryIncomplete:Boolean(visitorOutcome.failedRecords>0||visitorOutcome.unexaminedRecords>0),history:visitorOutcome};
      if(failure||visitorOutcome.status==='unavailable')return{outcome:{...base,status:'unavailable',reason:failure??'retained-history-unavailable'}};
      // Bounded audit history can be skipped only when the visitor has covered
      // every indexed success with authenticated descriptor bytes. This is
      // scheduling-cache coverage, never authentication of the unseen audit.
      if((visitorOutcome.failedRecords>0||visitorOutcome.unexaminedRecords>0)&&visitorOutcome.priorCoverageComplete!==true)return{outcome:{...base,status:'unavailable',reason:'retained-history-incomplete'}};
      if(!matchingRecords)return{outcome:{...base,status:'discovery',reason:seenRecords?'current-authority-unavailable':'no-retained-evidence'}};
      const priorUnits=[...units.values()].filter(row=>row.prior).map(row=>row.unit).sort(ordered);
      const candidates=[...units.values()].filter(row=>row.unknown&&!row.prior);
      const deferred=candidates.filter(row=>row.singleCeilingFailure||['analyzed-unsupported','prerequisite-unavailable'].includes(row.outcome));
      const deferredSet=new Set(deferred);
      const eligible=candidates.filter(row=>!deferredSet.has(row));
      eligible.sort((a,b)=>{
        const rank=row=>latestExhausted&&row.retryLatest?0:row.outcome===undefined?1:2;
        return rank(a)-rank(b)||ordered(a.unit,b.unit);
      });
      const allowance=latestExhausted?GO_INITIALIZATION_WORK_CEILING:workAllowance;
      const limit=Math.min(latestExhausted?1:batchSize,maximumUnits-priorUnits.length);
            const startupDeferred=[];
      const pendingStartup=[...startupCandidates].filter(([name,sourceDigest])=>{
        const attempt=startupAttempts.get(name);if(!attempt||attempt.sourceDigest!==sourceDigest)return true;
        if(attempt.outcome==='delivered')return false;
        if(attempt.requestedPackageCount===1&&Number.isSafeInteger(attempt.workAllowance)&&attempt.workAllowance>=65536){startupDeferred.push(name);return false;}
        return true;
      }).map(([name])=>name).sort((a,b)=>Number(startupAttempts.has(a))-Number(startupAttempts.has(b))||compare(a,b));
      const startupMetadataUnavailable=visitorOutcome.startupHistory?.status==='unavailable';
      const startupRetry=pendingStartup.length>0&&startupAttempts.has(pendingStartup[0]);
      const startupPackages=startupMetadataUnavailable?[]:pendingStartup.slice(0,startupRetry?1:32);
      const startupFields=startupPackages.length?{startupPackages}:{};
      const outcome={...base,startupCandidatePackages:startupCandidates.size,startupAttemptedPackages:startupAttempts.size,startupDeferredPackages:startupDeferred,startupSelectedPackages:startupPackages.length,startupUnselectedPackages:pendingStartup.length-startupPackages.length,startupAuditHistoryIncomplete:visitorOutcome.startupHistory?startupMetadataUnavailable:base.auditHistoryIncomplete,startupHistory:visitorOutcome.startupHistory,priorUnits:priorUnits.length,candidateUnits:candidates.length,deferredUnits:deferred.length,unselectedUnits:eligible.length,selectedUnits:0,workAllowance:allowance};
      if(!eligible.length&&!startupPackages.length)return{outcome:{...outcome,status:'no-progress',reason:startupMetadataUnavailable?'startup-history-unavailable':candidates.length?'remaining-units-deferred':'no-observed-unfinished-units'}};
      if(limit===0&&eligible.length&&!startupPackages.length)return{outcome:{...outcome,status:'unavailable',reason:'prior-role-capacity'}};
      // Keep every prior descriptor. Only new units can be shortened to fit the
      // exact canonical request bound; a single unit failing it is explicit.
      const wanted=eligible.slice(0,limit).map(row=>row.unit);let normalized,low=startupPackages.length?0:1,high=wanted.length;
      while(low<=high){
        const count=Math.floor((low+high)/2);
        try{const next=normalizeGoInitializationDemand({revision,target:selectedTarget,units:wanted.slice(0,count),priorUnits,workAllowance:allowance,...startupFields});normalized=next;low=count+1;}
        catch{high=count-1;}
      }
      const requested=normalized?.request.units??[];
      if(!normalized)return{outcome:{...outcome,status:'unavailable',reason:'prior-plus-request-byte-bound'}};
      return{demand:{units:normalized.request.units,priorUnits:normalized.request.priorUnits,workAllowance:allowance,...startupFields},outcome:{...outcome,status:'requested',selectedUnits:requested.length,unselectedUnits:eligible.length-requested.length,requestDigest:normalized.digest,requestBytes:Buffer.byteLength(normalized.json),target:selectedTarget}};
    },
  };
}
