import {parse} from '@babel/parser';
import {createHash} from 'node:crypto';
import {assuranceDigest} from './assurance-json.mjs';
import {analyzeTemporalSourceDomain} from './temporal-source-domain.mjs';
const sha=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const timerNames=new Set(['setTimeout','clearTimeout']);
const forbidden=new Set(['setInterval','clearInterval','setImmediate','queueMicrotask','process','global','globalThis','require','eval','Function','Worker','SharedArrayBuffer','Atomics']);
/** Narrow source-authorized one-file control domain. Unsupported constructs refuse before execution. */
export function compileTemporalSourceControls({path,source,plan,controls}) {
  if(typeof path!=='string'||!path||path.startsWith('/')||path.includes('\\')||path.split('/').some(x=>!x||x==='.'||x==='..')||typeof source!=='string'||Buffer.byteLength(source)>1024*1024)throw Error('Temporal source must be one bounded repository-relative JavaScript file');
  const ast=parse(source,{sourceType:'module'}),sourceDigest=sha(source),ports=[],edits=[],calleeNodes=new Set(),unsupportedConstructs=[];
  const walk=(node,visit)=>{if(!node||typeof node!=='object')return;visit(node);for(const [key,value]of Object.entries(node)){if(['loc','start','end','extra','comments','tokens'].includes(key))continue;if(Array.isArray(value))value.forEach(v=>walk(v,visit));else if(value&&typeof value==='object')walk(value,visit);}};
  walk(ast.program,node=>{
    if(node.type==='ImportDeclaration'||node.type==='ImportExpression'||node.type==='ExportAllDeclaration'||node.type==='ExportNamedDeclaration'&&node.source)throw Error('Temporal source imports require a separate complete installed source/control closure');
    if(node.type==='CallExpression'&&node.callee?.type==='Identifier'&&timerNames.has(node.callee.name)){
      const kind=node.callee.name;
      if(kind==='setTimeout'&&(node.arguments.length!==2||!['ArrowFunctionExpression','FunctionExpression'].includes(node.arguments[0]?.type)||node.arguments[1]?.type!=='NumericLiteral'||!Number.isSafeInteger(node.arguments[1].value)||node.arguments[1].value<0||node.arguments[1].value>86400000))throw Error('Temporal timers require one inline callback and finite literal delay');
      if(kind==='clearTimeout'&&node.arguments.length!==1)throw Error('Temporal timer cancellation requires one exact handle');
      const anchor={path,sourceDigest,startOffset:Buffer.byteLength(source.slice(0,node.start)),endOffset:Buffer.byteLength(source.slice(0,node.end)),callee:kind,expressionDigest:sha(source.slice(node.start,node.end))};
      const anchorSha256=assuranceDigest(anchor),id='PORT-'+anchorSha256.slice(7,31);
      ports.push({id,kind,anchor,anchorSha256,...(kind==='setTimeout'?{delayMs:node.arguments[1].value}:{})});
      calleeNodes.add(node.callee);
      edits.push({start:node.callee.start,end:node.callee.end,text:`globalThis[Symbol.for("worlds.temporal.controls")].${kind==='setTimeout'?'timer':'clearTimer'}`});
      edits.push({start:node.arguments[0].start,end:node.arguments[0].start,text:JSON.stringify(id)+','});
    }
  });
  const domain=plan&&controls?analyzeTemporalSourceDomain(ast.program,{plan,controls}):null;
  walk(ast.program,node=>{
    if(node.type==='Identifier'&&(forbidden.has(node.name)||timerNames.has(node.name)&&!calleeNodes.has(node)))throw Error('Temporal source has unsupported native scheduling, escape or shadowed timer binding: '+node.name);
    if(node.type==='CallExpression'&&node.callee?.type==='Import')throw Error('Temporal dynamic import is unsupported');
    if(!domain&&['CallExpression','NewExpression'].includes(node.type)&&!calleeNodes.has(node.callee)){
      const anchor={path,sourceDigest,startOffset:Buffer.byteLength(source.slice(0,node.start)),endOffset:Buffer.byteLength(source.slice(0,node.end)),expressionDigest:sha(source.slice(node.start,node.end))};
      unsupportedConstructs.push({kind:'unproven-call-scheduling',anchor,anchorSha256:assuranceDigest(anchor)});
    }
    if(!domain&&['WhileStatement','DoWhileStatement','ForStatement','ForInStatement','ForOfStatement'].includes(node.type))unsupportedConstructs.push({kind:'unbounded-control-flow',startOffset:Buffer.byteLength(source.slice(0,node.start)),endOffset:Buffer.byteLength(source.slice(0,node.end))});
  });
  for(const {node,kind} of domain?.findings??[]){
    const anchor={path,sourceDigest,startOffset:Buffer.byteLength(source.slice(0,node.start)),endOffset:Buffer.byteLength(source.slice(0,node.end)),expressionDigest:sha(source.slice(node.start,node.end))};
    unsupportedConstructs.push({kind,anchor,anchorSha256:assuranceDigest(anchor)});
  }
  if(ports.length>128||unsupportedConstructs.length>1024)throw Error('Temporal source control port or frontier bound exceeded');
  let transformedSource=source;
  for(const edit of edits.sort((a,b)=>b.start-a.start||b.end-a.end))transformedSource=transformedSource.slice(0,edit.start)+edit.text+transformedSource.slice(edit.end);
  ports.sort((a,b)=>a.anchor.startOffset-b.anchor.startOffset);
  const installation={kind:'OwnedTemporalSourceInstallation',version:1,files:[{path,sourceDigest,transformedDigest:sha(transformedSource)}],ports,unsupportedConstructs,...(domain?{selection:domain.selection}: {})};
  return {installation,installationDigest:assuranceDigest(installation),sourceInventoryDigest:assuranceDigest(installation.files.map(({path,sourceDigest})=>({path,sourceDigest}))),transformedSource};
}
export function verifyTemporalSourceInstallation(installation,sources,context={}) {
  if(!Array.isArray(sources)||sources.length!==1)throw Error('Temporal installation requires its exact bounded source file');
  const rebuilt=compileTemporalSourceControls({...sources[0],...context});
  if(assuranceDigest(rebuilt.installation)!==assuranceDigest(installation))throw Error('Temporal installation differs from actual source controls');
  return rebuilt;
}
