import {assuranceDigest} from '@thewrkr/worlds';
import {validateHttpSourceSet,httpSourceSetDigest,type HttpSourceScope} from '@thewrkr/worlds/http-source-set';
export interface VerifiedHttpSourceSet {kind:'ResolveVerifiedHttpSourceSet';version:1;planDigest:string;producerRepositoryId:string;producerRevision:string;producerReceiptDigest:string;outputDigest:string;causalCompleteness:false}
const object=(value:unknown):Record<string,any>=>{if(!value||typeof value!=='object'||Array.isArray(value))throw Error('HTTP source-set receipt is absent');return value as Record<string,any>;};
const digest=(value:unknown):value is string=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
export function verifyHttpSourceSet(input:{plan:unknown;consumer:HttpSourceScope;evidence:unknown;output:unknown}):VerifiedHttpSourceSet{
 const plan=validateHttpSourceSet(input.plan,input.consumer),evidence=object(input.evidence),world=object(evidence.httpSourceSet),producer=object(world.producer),session=object(producer.session),cleanup=object(producer.cleanup),consumerSession=object(evidence.session),consumerCleanup=object(evidence.cleanup),link=object(consumerSession.liveDependency);
 if(world.kind!=='WorldsHttpSourceSetEvidence'||world.version!==1||world.causalCompleteness!==false||world.planDigest!==httpSourceSetDigest(plan,input.consumer)
  ||world.binding?.environment!==plan.binding.environment||world.binding?.mode!=='live-owned-http'
  ||producer.repositoryId!==plan.producer.repositoryId||producer.revision!==plan.producer.revision||producer.sourceAccessRef!==plan.producer.sourceAccessRef||producer.grantGeneration!==plan.producer.grantGeneration
  ||!digest(producer.image)||!digest(producer.capsuleDigest)||session.kind!=='WorldsRepositoryServiceSession'||session.version!==1||session.status!=='closed'||session.revision!==producer.revision||session.image!==producer.image||session.capsuleDigest!==producer.capsuleDigest||session.port!==plan.producer.port||session.networkPolicy!=='deny-egress'
  ||typeof session.containerId!=='string'||!/^[a-f0-9]{64}$/u.test(session.containerId)||link.containerId!==session.containerId||link.port!==plan.producer.port||link.environment!==plan.binding.environment
  ||cleanup.kind!=='WorldsServiceCleanupReceipt'||cleanup.status!=='closed'||cleanup.id!==session.id||cleanup.revision!==producer.revision||!digest(cleanup.digest)
  ||consumerSession.kind!=='WorldsRepositoryServiceSession'||consumerSession.version!==1||consumerSession.status!=='running'||consumerCleanup.kind!=='WorldsServiceCleanupReceipt'||!digest(consumerCleanup.digest)
  ||consumerSession.revision!==input.consumer.revision||consumerSession.networkPolicy!=='deny-egress'||consumerCleanup.status!=='closed'||consumerCleanup.id!==consumerSession.id||consumerCleanup.revision!==input.consumer.revision
  ||evidence.source!==input.consumer.revision||evidence.outputDigest!==assuranceDigest(input.output))throw Error('Live HTTP source-set execution does not match both source identities and owned cleanup');
 const {digest:consumerSessionDigest,...consumerSessionBody}=consumerSession;
 if(consumerSessionDigest!==assuranceDigest(consumerSessionBody))throw Error('Consumer closed-session receipt differs from its body');
 const {digest:sessionDigest,...body}=session;
 if(sessionDigest!==assuranceDigest(body)||cleanup.digest!==sessionDigest)throw Error('Producer closed-session receipt differs from cleanup');
 return {kind:'ResolveVerifiedHttpSourceSet',version:1,planDigest:world.planDigest,producerRepositoryId:producer.repositoryId,producerRevision:producer.revision,producerReceiptDigest:sessionDigest,outputDigest:evidence.outputDigest,causalCompleteness:false};
}
