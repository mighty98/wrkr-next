const physicalCheck=<T>(phase:string,run:()=>T):T=>{try{return run();}catch(error){markAnalysisPreparationFailure(error,phase);throw error;}};
import {markAnalysisPreparationFailure} from '../service/analysis-work-failure.js';
const physicalFailure=(phase:string,error:Error):Error=>{markAnalysisPreparationFailure(error,phase);return error;};
import {verifyGoDeclarationIdentitySources} from './go-declaration-identities.js';
import {validateGoCallableReturns} from "@thewrkr/worlds/go-callable-return";
import {verifyGoCallableReturnSources} from "./go-callable-return-source.js";
import {verifyGoLiteralPhysicalSources} from './go-literal-callables.js';
import {verifyGoInstantiatedEffects} from "./go-instantiated-effects.js";
import {verifyGoEvaluationSources} from "./go-evaluation-provenance.js";
import {goEffectRegistry,goEffectReferenceKey} from "./go-repository-effects.js";
import {goCompilerInstantiationRegistry,type GoCallInstantiationIndex} from "./go-call-instantiation.js";
import {goBindingActualInputs} from "@thewrkr/worlds/go-variadic-pack";
import {createHash} from "node:crypto";
import {hasGoEvaluationProvenance,hasGoPhysicalCoordinates,hasGoRepositoryEffects,hasGoInitialization,hasGoBindingShards,getGoCallBindings,type GoCompilerSemanticFacts} from "./go-compiler-calls.js";
import {goSourceFormalVerifier} from "./go-source-formals.js";
export type GoCompilerSource = {content:Buffer;bytes:number;starts:number[]};
const sha256=(value:Buffer)=>createHash("sha256").update(value).digest("hex");
/** Physical source checks only. Structural/build admission remains separate. */
export function verifyGoInstantiationPhysicalMemberships(index:GoCallInstantiationIndex,observation:Pick<GoCompilerSemanticFacts,"symbols"|"calls">,sourceLines:Map<string,GoCompilerSource>,formalVerifiers=new Map<string,ReturnType<typeof goSourceFormalVerifier>>(),sourceForDependency?:(packageName:string,path:string,fileDigest:string)=>GoCompilerSource|undefined):void{
 const instances=new Map(index.instances.map(entry=>[entry.id,entry]));
 for(const member of index.memberships){
      const source=sourceLines.get(member.path),owner=observation.symbols.find(symbol=>symbol.id===member.owner),instance=instances.get(member.instance)!;
      if(!source||!owner||!instance||owner.path!==member.path||member.endOffset>source.bytes||`sha256:${sha256(source.content)}`!==member.fileDigest)throw physicalFailure('physical-condition-01',Error("Go instance membership lacks its physical owner."));
      let verify=formalVerifiers.get(member.path);if(!verify){verify=goSourceFormalVerifier(source.content,member.path);formalVerifiers.set(member.path,verify);}
      const initializer=owner.sourceKind==="package-initializer",initializerOffset=initializer&&owner.id.match(/:variable-init@(\d+)$/u)?.[1];
      const extent=initializer?{bodyOffset:initializerOffset===undefined?source.starts[owner.startLine-1]!:Number(initializerOffset),endOffset:source.starts[owner.endLine]??source.bytes}:verify.ownerExtent(owner.id,owner.startLine,owner.endLine,"entryId" in owner&&typeof owner.entryId==="string"?owner.entryId:undefined);
      if(!extent||member.startOffset<extent.bodyOffset||member.endOffset>extent.endOffset||!verify.callDesignator(member.startOffset,member.endOffset,member.designatorStartOffset,member.designatorEndOffset))throw physicalFailure('physical-condition-02',Error("Go instance membership differs from its physical call expression."));
      const line=source.starts.findLastIndex(start=>start<=member.startOffset)+1,column=member.startOffset-source.starts[line-1]!+1;
      if(!observation.calls.some(call=>call.owner===member.owner&&call.path===member.path&&call.line===line&&call.column===column&&call.kind==="direct"&&call.target===instance.instance.origin))throw physicalFailure('physical-condition-03',Error("Go instance membership differs from its compiler call."));
    }
}
/** Instance-body physical checks; source/build authority is verified separately. */
export function verifyGoInstantiatedPhysicalSources(observation:GoCompilerSemanticFacts,sourceLines:Map<string,GoCompilerSource>,formalVerifiers=new Map<string,ReturnType<typeof goSourceFormalVerifier>>(),sourceForDependency?:(packageName:string,path:string,fileDigest:string)=>GoCompilerSource|undefined):void{
    if(observation.declarationIdentities)physicalCheck('physical-declaration-identities',()=>verifyGoDeclarationIdentitySources(observation.declarationIdentities!,{source:path=>sourceLines.get(path),sourceDigest:path=>observation.sourceDigests[path],...(sourceForDependency?{sourceForDependency}:{})}));
    if(observation.instantiatedEffects){
      const overlay=physicalCheck('physical-instantiated-effects',()=>verifyGoInstantiatedEffects(observation,observation.instantiatedEffects!)),registry=goEffectRegistry(observation.dependencyInventory!,"repositoryEffects" in observation?observation.repositoryEffects:undefined);
      const physicalDependencySummaries=new Set(overlay.summaries.filter(summary=>summary.evaluationVersion===5&&summary.ref.domain!=="repository").map(summary=>goEffectReferenceKey(summary.ref)));
      for(const view of overlay.views){if(view.ref.domain!=="repository"&&!physicalDependencySummaries.has(goEffectReferenceKey(view.ref)))continue;const effect=view.effect,source=effect.path?(view.ref.domain==="repository"?sourceLines.get(effect.path):effect.fileDigest?sourceForDependency?.(view.ref.function.split("#")[0]!,effect.path,effect.fileDigest):undefined):undefined;if(!source||effect.startOffset===undefined||effect.endOffset===undefined||`sha256:${sha256(source.content)}`!==effect.fileDigest||`sha256:${sha256(source.content.subarray(effect.startOffset,effect.endOffset))}`!==effect.bodyDigest)throw physicalFailure('physical-condition-04',Error("Instantiated effect differs from its physical declaration."));
        const lineAt=(offset:number)=>source.starts.findLastIndex(start=>start<=offset)+1;
        for(const witness of [...effect.inputWrites.writes.map(row=>row.witness),...effect.resultAliases.aliases.map(row=>row.witness)])if(lineAt(witness.startOffset)!==witness.startLine||lineAt(witness.endOffset-1)!==witness.endLine)throw physicalFailure('physical-condition-05',Error("Instantiated effect witness differs from physical source coordinates."));
      }
      const verifier=(path:string)=>{let value=formalVerifiers.get(path);if(!value){const source=sourceLines.get(path);if(!source)throw physicalFailure('physical-condition-06',Error("Instantiated evaluation source missing."));value=goSourceFormalVerifier(source.content,path);formalVerifiers.set(path,value);}return value;};
      const owner=(id:string)=>observation.symbols.find(symbol=>symbol.id===id)??registry.target(id)?.symbol;
      physicalCheck('physical-receiver-adjustment',()=>verifyGoReceiverAdjustmentPhysicalSources(observation,overlay.summaries.flatMap(summary=>summary.nodes.flatMap(node=>node.kind==='call-result'&&node.receiverAdjustment?[{receiverAdjustment:node.receiverAdjustment}]:[])),path=>sourceLines.get(path),formalVerifiers));
      const evaluationContext:Parameters<typeof verifyGoEvaluationSources>[1]={...(sourceForDependency?{sourceForDependency}:{}),...(observation.callInstantiationIndex?{structuralTypes:observation.callInstantiationIndex.types}:{}),source:path=>sourceLines.get(path),sourceDigest:path=>observation.sourceDigests[path],typeSpan:(path,start,end)=>verifier(path).typeSpan(start,end),ownerExtent:(id,path)=>{const symbol=owner(id);return symbol&&symbol.path===path?verifier(path).ownerExtent(id,symbol.startLine,symbol.endLine):undefined;},formal:(id,path,kind,index,offset)=>{const symbol=owner(id);return Boolean(symbol&&verifier(path)(id,symbol.startLine,symbol.endLine,kind,index,offset));},sites:[]};for(const summary of overlay.summaries)if(summary.callableReturns){validateGoCallableReturns(summary.callableReturns,summary,observation.callInstantiationIndex!.types,observation.dependencyInventory,observation);verifyGoCallableReturnSources(summary,observation.callInstantiationIndex!.types,evaluationContext);}physicalCheck('physical-evaluation-sources',()=>verifyGoEvaluationSources({expressions:[],summaries:overlay.summaries},evaluationContext));
      if(observation.literalCallables){physicalCheck('physical-literal-sources',()=>verifyGoLiteralPhysicalSources(observation,observation.literalCallables!,evaluationContext));physicalCheck('physical-receiver-adjustment',()=>verifyGoReceiverAdjustmentPhysicalSources(observation,observation.literalCallables!.records.flatMap(row=>row.evaluation.nodes.flatMap(node=>node.kind==='call-result'&&node.receiverAdjustment?[{receiverAdjustment:node.receiverAdjustment}]:[])),path=>sourceLines.get(path),formalVerifiers));}
    }
}
export function verifyGoReceiverAdjustmentPhysicalSources(observation:GoCompilerSemanticFacts,sites:readonly {receiverAdjustment?:import("@thewrkr/worlds/go-receiver-adjustment").GoReceiverAdjustment|undefined}[],sourceForPath:(path:string)=>GoCompilerSource|undefined,formalVerifiers=new Map<string,ReturnType<typeof goSourceFormalVerifier>>()):void{
    const receiverTypes=new Map(observation.callInstantiationIndex?.types.map(row=>[row.id,row.type])??[]);
    for(const site of sites)for(const step of site.receiverAdjustment?.steps??[])if(step.kind==='field'){
      const source=sourceForPath(step.declaration.path),ownerType=receiverTypes.get(step.fromTypeKey);if(!source||observation.sourceDigests[step.declaration.path]!==step.declaration.fileDigest||`sha256:${sha256(source.content)}`!==step.declaration.fileDigest||ownerType?.kind!=='named'||ownerType.package!==step.declaration.package||typeof ownerType.name!=='string')throw physicalFailure('physical-condition-07',Error('Receiver field lacks its named original source owner.'));
      let verifier=formalVerifiers.get(step.declaration.path);if(!verifier){verifier=goSourceFormalVerifier(source.content,step.declaration.path);formalVerifiers.set(step.declaration.path,verifier);}const range=step.declaration.source;for(const [offset,line,column]of [[range.startOffset,range.startLine,range.startColumn],[range.endOffset,range.endLine,range.endColumn]])if(source.starts[line!-1]===undefined||source.starts[line!-1]!+column!-1!==offset||source.starts[line!]!==undefined&&offset!>=source.starts[line!]!)throw physicalFailure('physical-condition-08',Error('Receiver field source coordinates differ.'));
      if(!verifier.embeddedStructField(ownerType.name,step.index,step.name,range.startOffset,range.endOffset))throw physicalFailure('physical-condition-09',Error('Receiver field differs from its enclosing original struct declaration.'));
    }

}
/** Shared physical source validation for runtime and static compiler records. */
export function verifyGoCompilerPhysicalSources(observation:GoCompilerSemanticFacts,sourceLines:Map<string,GoCompilerSource>,formalVerifiers=new Map<string,ReturnType<typeof goSourceFormalVerifier>>(),sourceForDependency?:(packageName:string,path:string,fileDigest:string)=>GoCompilerSource|undefined):void {
    const instantiations=goCompilerInstantiationRegistry(observation);
    physicalCheck('physical-receiver-adjustment',()=>verifyGoReceiverAdjustmentPhysicalSources(observation,getGoCallBindings(observation,true).sites,path=>sourceLines.get(path),formalVerifiers));
    if(instantiations)physicalCheck('physical-instance-membership',()=>verifyGoInstantiationPhysicalMemberships(instantiations.index,observation,sourceLines,formalVerifiers));

    if(hasGoEvaluationProvenance(observation)){
      const verifier=(path:string)=>{let value=formalVerifiers.get(path);if(!value){const source=sourceLines.get(path);if(!source)throw physicalFailure('physical-condition-10',Error("Caller evaluation source missing."));value=goSourceFormalVerifier(source.content,path);formalVerifiers.set(path,value);}return value;};
      const symbols=new Map(observation.symbols.map(symbol=>[symbol.id,symbol]));
      physicalCheck('physical-evaluation-sources',()=>verifyGoEvaluationSources(observation.evaluationProvenance,{...(observation.callInstantiationIndex?{structuralTypes:observation.callInstantiationIndex.types}:{}),source:path=>sourceLines.get(path),sourceDigest:path=>observation.sourceDigests[path],typeSpan:(path,start,end)=>verifier(path).typeSpan(start,end),ownerExtent:(id,path)=>{const symbol=symbols.get(id);return symbol&&symbol.path===path?verifier(path).ownerExtent(id,symbol.startLine,symbol.endLine):undefined;},formal:(id,path,kind,index,offset)=>{const symbol=symbols.get(id);return Boolean(symbol&&symbol.path===path&&verifier(path)(id,symbol.startLine,symbol.endLine,kind,index,offset));},sites:getGoCallBindings(observation,true).sites}));
    }
    verifyGoInstantiatedPhysicalSources(observation,sourceLines,formalVerifiers,sourceForDependency);
    if (hasGoPhysicalCoordinates(observation)) {
      for (const symbol of observation.symbols) { const source = sourceLines.get(symbol.path); if (!source || symbol.endLine > source.starts.length) throw physicalFailure('physical-condition-11',new Error("Physical compiler symbol escapes its source file.")); }
      const positions = [...observation.calls, ...observation.directState.accesses, ...observation.directState.aliases ?? [], ...observation.directState.gaps, ...observation.directState.variables.filter(variable => variable.path && variable.line && variable.column)];
      for (const position of positions) {
        const source = position.path ? sourceLines.get(position.path) : undefined, line = position.line, column = position.column;
        if (!source || line === undefined || column === undefined || source.starts[line - 1] === undefined) throw physicalFailure('physical-condition-12',new Error("Physical compiler coordinate lacks its source line."));
        const offset = source.starts[line - 1]! + column - 1;
        if (offset >= source.bytes || offset >= (source.starts[line] ?? source.bytes) || (source.content[offset]! & 0xc0) === 0x80) throw physicalFailure('physical-condition-13',new Error("Physical compiler column is not a valid UTF-8 source position."));
      }
    }
    if (hasGoRepositoryEffects(observation)) for (const effect of observation.repositoryEffects.functions) {
      if (!effect.path) continue;
      const source = sourceLines.get(effect.path);
      if (!source) throw physicalFailure('physical-condition-14',new Error("Repository effect source is absent from compiler-bound bytes."));
      if (effect.startOffset !== undefined && effect.endOffset !== undefined) {
        if (effect.startOffset < 0 || effect.endOffset > source.bytes || effect.endOffset <= effect.startOffset || `sha256:${sha256(source.content.subarray(effect.startOffset, effect.endOffset))}` !== effect.bodyDigest) throw physicalFailure('physical-condition-15',new Error("Repository effect declaration digest differs from source bytes."));
        const lineAt = (offset: number) => { let line = 0; while (line + 1 < source.starts.length && source.starts[line + 1]! <= offset) line++; return line + 1; };
        if (lineAt(effect.startOffset) !== effect.startLine || lineAt(effect.endOffset - 1) !== effect.endLine) throw physicalFailure('physical-condition-16',new Error("Repository effect declaration lines differ from source bytes."));
        for (const witness of [...effect.inputWrites.writes.map(write => write.witness), ...effect.resultAliases.aliases.map(alias => alias.witness)]) if (lineAt(witness.startOffset) !== witness.startLine || lineAt(witness.endOffset - 1) !== witness.endLine) throw physicalFailure('physical-condition-17',new Error("Repository effect witness lines differ from source bytes."));
      }
    }
    if (hasGoInitialization(observation) && observation.initializationInventory.inventory.version === 4) for (const effect of observation.initializationInventory.inventory.calleeEffects?.functions ?? []) {
      if (effect.domain !== "repository") continue;
      const source = sourceLines.get(effect.path);
      if (!source || effect.endOffset > source.bytes || `sha256:${sha256(source.content.subarray(effect.startOffset, effect.endOffset))}` !== effect.bodyDigest) throw physicalFailure('physical-condition-18',new Error("Initialization invocation declaration differs from compiler-bound repository bytes."));
      const lineAt = (offset: number) => { let lo = 0, hi = source.starts.length; while (lo + 1 < hi) { const mid = (lo + hi) >>> 1; if (source.starts[mid]! <= offset) lo = mid; else hi = mid; } return lo + 1; };
      if (lineAt(effect.startOffset) !== effect.startLine || lineAt(effect.endOffset - 1) !== effect.endLine) throw physicalFailure('physical-condition-19',new Error("Initialization invocation physical declaration lines differ from source bytes."));
    }
    if (observation.version !== 1) for (const site of getGoCallBindings(observation, true).sites) {
      const source = sourceLines.get(site.path)!;
      for (const range of [site, ...site.actuals]) for (const [offset, line, column] of [[range.startOffset, range.line, range.column], [range.endOffset, range.endLine, range.endColumn]] as const) {
        if (offset > source.bytes || source.starts[line - 1] === undefined || source.starts[line - 1]! + column - 1 !== offset || source.starts[line] !== undefined && offset >= source.starts[line]!) throw physicalFailure('physical-condition-20',new Error("Typed call byte range differs from repository source coordinates."));
      }
      if ("resultUse" in site && "resultStorage" in site) {
        const ranges = [...site.resultUse.writes.flatMap(write => [write.witness, ...write.viaLocals.flatMap(local => [local.definition, local.initializer])]), ...goBindingActualInputs(site).flatMap(input => "resultOrigins" in input ? input.resultOrigins.flatMap(origin => origin.viaLocals.flatMap(local => [local.definition, local.initializer])) : [])];
        const chains = [...site.resultUse.writes.map(write => write.viaLocals), ...goBindingActualInputs(site).flatMap(input => "resultOrigins" in input ? input.resultOrigins.map(origin => origin.viaLocals) : [])];
        for (const chain of chains) for (const local of chain) {
          const token = source.content.subarray(local.definition.startOffset, local.definition.endOffset).toString("utf8");
          if (!/^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(token)) throw physicalFailure('physical-condition-21',new Error("Result-origin declaration witness is not a source identifier token."));
        }
        for (const range of ranges) for (const [offset, line, column] of [[range.startOffset, range.startLine, range.startColumn], [range.endOffset, range.endLine, range.endColumn]] as const) {
          if (offset > source.bytes || source.starts[line - 1] === undefined || source.starts[line - 1]! + column - 1 !== offset || source.starts[line] !== undefined && offset >= source.starts[line]!) throw physicalFailure('physical-condition-22',new Error("Typed result-use byte range differs from repository source coordinates."));
        }
      }
      const owner = observation.symbols.find(symbol => symbol.id === site.owner) ?? ((hasGoBindingShards(observation)) ? observation.callBindingShards.index.owners.find(owner => owner.owner === site.owner) : undefined)!;
      for (const input of goBindingActualInputs(site)) if (input.root.kind === "local" || input.root.kind === "formal") {
        const offset = Number(input.root.id.slice(input.root.id.lastIndexOf(":") + 1));
        if (!Number.isSafeInteger(offset)) throw physicalFailure('physical-condition-23',new Error("Typed lexical declaration offset is invalid."));
        if (input.root.kind === "formal") {
          let verify = formalVerifiers.get(site.path);
          if (!verify) { verify = goSourceFormalVerifier(source.content, site.path); formalVerifiers.set(site.path, verify); }
          if (!verify(site.owner, owner.startLine, owner.endLine, input.root.formalKind, input.root.index, offset)) throw physicalFailure('physical-condition-24',new Error("Typed formal declaration differs from its exact repository header and ordinal."));
        } else if (offset < source.starts[owner.startLine - 1]! || offset >= (source.starts[owner.endLine] ?? source.bytes)) throw physicalFailure('physical-condition-25',new Error("Typed lexical declaration lies outside its repository owner."));
      }
    }
}
