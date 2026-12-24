import {createHash} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds';
import {rustLexicalCode} from '../runtime/topology-packs.js';
import {requireObservedRustDefinitionSurvival,type ObservedRustDefinitionSurvival} from './rust-definition-survival.js';
const hash=(b:Buffer)=>'sha256:'+createHash('sha256').update(b).digest('hex');
interface Header {name:string;kind:'Struct'|'Enum';start:number;end:number}
/** Narrow independent syntax recognition: original top-level public nominal
 * headers only. Nested scopes and macro token trees cannot nominate headers. */
export function rustPublicNominalHeaders(bytes:Buffer):Header[]{
 const body=new TextDecoder('utf-8',{fatal:true}).decode(bytes),masked=rustLexicalCode(body),tokens:Array<{text:string;start:number;end:number}>=[];let last=0,offset=0;
 for(const match of masked.matchAll(/(?:r#)?[\p{ID_Start}_][\p{ID_Continue}]*|[^\s]/gu)){if(tokens.length>=100000)throw Error('Rust declaration token budget');const at=match.index;offset+=Buffer.byteLength(body.slice(last,at));const end=offset+Buffer.byteLength(body.slice(at,at+match[0].length));tokens.push({text:match[0],start:offset,end});offset=end;last=at+match[0].length;}
 const stack:string[]=[],headers:Header[]=[],pairs:Record<string,string>={'(':')','[':']','{':'}'};
 for(let i=0;i<tokens.length;i++){const t=tokens[i]!;if(!stack.length&&t.text==='pub'&&['struct','enum'].includes(tokens[i+1]?.text??'')&&/^(?:r#)?[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(tokens[i+2]?.text??'')){const name=tokens[i+2]!;headers.push({name:name.text.replace(/^r#/u,''),kind:tokens[i+1]!.text==='struct'?'Struct':'Enum',start:t.start,end:name.end});}
 if(pairs[t.text]){if(stack.length>=256)throw Error('Rust declaration nesting budget');stack.push(pairs[t.text]!);}else if([')',']','}'].includes(t.text)){if(stack.pop()!==t.text)throw Error('Rust declaration delimiter mismatch');}}
 if(stack.length)throw Error('Rust declaration delimiter mismatch');return headers;
}
/** Every positive correspondence is bound to an admitted compiler context and
 * independently read original bytes. This is MAY exposure, never effect closure. */
export async function projectRustDefinitionTopology(handle:ObservedRustDefinitionSurvival,context:{revision:string;tree:string;source:(path:string,maxBytes:number)=>Promise<Buffer>;signal?:AbortSignal}){
 const packet=requireObservedRustDefinitionSurvival(handle,context.revision,context.tree),headers=new Map<string,Header[]>();let total=0,totalHeaders=0;
 for(const file of packet.files){context.signal?.throwIfAborted();const limit=Math.min(16777216,67108864-total),bytes=await context.source(file.path,limit);if(!Buffer.isBuffer(bytes)||bytes.length!==file.byteLength||bytes.length>limit||hash(bytes)!==file.digest)throw Error('Rust topology pinned source differs');total+=bytes.length;const selected=rustPublicNominalHeaders(bytes);totalHeaders+=selected.length;if(totalHeaders>65536)throw Error('Rust header inventory budget');headers.set(file.path,selected);}
 const nodes:Array<{id:string;kind:'source-file'|'declaration'|'root-export';name:string;path?:string;start?:number;end?:number}>=[],edges:Array<{from:string;to:string;kind:'may-declare'|'may-expose'}>=[],omitted:Array<{definitionId:string;reason:string}>=[],accepted=new Map<string,string>(),files=new Map<string,string>();
 const identity=(value:unknown)=>assuranceDigest({packetDigest:packet.packetDigest,contextDigest:packet.contextDigest,value});
 for(const d of packet.definitions){let reason:string|undefined;if(d.expanded||d.expansion.kind!=='Root')reason='macro-generated-or-nonroot-expansion';else if(d.visibility!=='public'||!['Struct','Enum'].includes(d.kind))reason='unsupported-declaration-form';else{const name=d.definition.split('::').at(-1)!,matches=headers.get(d.source.path)!.filter(h=>h.name===name&&h.kind===d.kind);if(matches.length!==1)reason='missing-or-ambiguous-original-header';else if(matches[0]!.start!==d.source.start||matches[0]!.end!==d.source.end)reason='original-header-span-mismatch';}
 if(reason){omitted.push({definitionId:d.id,reason});continue;}let fileId=files.get(d.source.path);if(!fileId){fileId=identity({file:d.source.path});files.set(d.source.path,fileId);nodes.push({id:fileId,kind:'source-file',name:d.source.path,path:d.source.path});}const id=identity({definition:d.id,source:d.source});nodes.push({id,kind:'declaration',name:d.definition,path:d.source.path,start:d.source.start,end:d.source.end});edges.push({from:fileId,to:id,kind:'may-declare'});accepted.set(d.id,id);}
 const omittedExports=[...packet.omittedExports];for(const e of packet.exports){const target=accepted.get(e.definitionId);if(!target){omittedExports.push({name:e.name,reason:'original-public-nominal-header-unavailable'});continue;}const id=identity({export:e.name,definition:e.definitionId});nodes.push({id,kind:'root-export',name:e.name});edges.push({from:id,to:target,kind:'may-expose'});}
 return {kind:'ObservedRustDeclarationTopology' as const,version:1,revision:context.revision,nodeReceiptDigest:handle.nodeReceiptDigest,packetDigest:packet.packetDigest,contextDigest:packet.contextDigest,nodes,edges,omitted,omittedExports,unknowns:[...packet.unknowns,'runtime-effects-unproven','other-declaration-forms-unprojected'],effectClosure:false as const};
}
