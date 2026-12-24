import {resolveRepositoryBuildStorageOptions} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {validateRustDefinitionSurvivalInput} from '@thewrkr/worlds-contracts/rust-definition-survival';
import {collectRustDefinitionSurvival} from '@thewrkr/worlds-worker/rust/rust-definition-survival';
/** The normal executor binds/signs this compiler observation to the source grant.
 * No runtime application behavior, macro effect, or alternate cfg is certified. */
export function createRustDefinitionSurvivalAssuranceAdapter(options={}){
 return Object.freeze({id:'rust-definition-survival',inputModes:['rust-definition-survival'],roles:['observation'],maximumCode:'extracted',maximumFidelity:'real',evidenceRetained:async()=>({status:'not-applicable',reason:'source-scoped-observation'}),async execute({source,input,signal}){
  validateRustDefinitionSurvivalInput(input);
  if(!options.buildResources||!Number.isFinite(options.buildResources.memoryMB)||!Number.isFinite(options.buildResources.cpus)||options.buildResources.memoryMB<2048||options.buildResources.cpus<1)throw Object.assign(Error('Rust compiler observation requires operator admission for 2GiB and one CPU'),{code:'RUST_COMPILER_RESOURCES_UNAVAILABLE'});
  const storage=resolveRepositoryBuildStorageOptions(options);
  const evidence=await collectRustDefinitionSurvival({...options,...storage,source,input,signal});
  const output={kind:'RustDefinitionSurvivalDelivery',version:1,packetDigest:evidence.packetDigest,definitionCount:evidence.definitions.length,exportCount:evidence.exports.length,codeAuthority:evidence.codeAuthority,effectClosure:false,unknowns:evidence.unknowns};
  return {status:'passed',traceIds:[],output,outputDigest:assuranceDigest(output),evidence,evidenceDigest:assuranceDigest(evidence)};
 }});
}
