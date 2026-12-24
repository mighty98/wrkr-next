// Wire/algebra checks only. Original-source control coverage is admitted by Resolve.
const fail=()=>{throw Error('Invalid Go evaluation control flow');};
const integer=x=>Number.isSafeInteger(x)&&x>=0;
const exact=(x,keys)=>{if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).sort().join('\0')!==[...keys].sort().join('\0'))fail();};
const range=x=>{exact(x,['startOffset','endOffset','startLine','endLine','startColumn','endColumn']);if(!Object.values(x).every(integer)||x.endOffset<=x.startOffset||x.startLine<1||x.startColumn<1||x.endColumn<1||x.endLine<x.startLine||x.endLine===x.startLine&&x.endColumn-x.startColumn!==x.endOffset-x.startOffset)fail();};
export function verifyGoEvaluationControlFlow(summary,types){
 if(summary?.evaluationVersion!==5)fail();const f=summary.controlFlow;
 exact(f,['version','guards','branches','returns','complete','unknowns']);
 if(f.version!==1||!Array.isArray(f.guards)||f.guards.length<2||f.guards.length>4096||!Array.isArray(f.branches)||f.branches.length>4096||!Array.isArray(f.returns)||f.returns.length>4096||!Array.isArray(f.unknowns)||f.unknowns.length>256||f.unknowns.some(s=>typeof s!=='string'||!s||s.length>4096)||f.complete!==(f.unknowns.length===0)||!Array.isArray(summary.nodes)||!Array.isArray(summary.roots))fail();
 const guards=f.guards,keys=new Map(),predicates=new Set(),structural=new Map((types??[]).map(e=>[e.id,e.type]));
 const node=id=>{if(!integer(id)||id>=summary.nodes.length)fail();return summary.nodes[id];};
 const guard=id=>{if(!integer(id)||id>=guards.length)fail();return guards[id];};
 const signature=g=>JSON.stringify(g.kind==='predicate'?[g.kind,g.node,g.truth]:g.kind==='and'||g.kind==='or'?[g.kind,g.operands]:[g.kind]);
 for(let id=0;id<guards.length;id++){const g=guards[id];if(g?.id!==id)fail();
  exact(g,g.kind==='predicate'?['id','kind','node','truth']:g.kind==='and'||g.kind==='or'?['id','kind','operands']:['id','kind']);
  if(id<2){if(g.kind!==(id===0?'true':'false'))fail();}else if(g.kind==='predicate'){const n=node(g.node);const type=structural.get(n.typeKey);if(typeof g.truth!=='boolean'||!type||!(type.kind==='basic'&&['bool','untyped bool'].includes(type.name)||type.kind==='named'))fail();predicates.add(g.node);}else if(g.kind==='and'||g.kind==='or'){
   if(!Array.isArray(g.operands)||g.operands.length<2||g.operands.length>4096||g.operands.some((n,i)=>!integer(n)||n>=id||n<2||i>0&&n<=g.operands[i-1]||guards[n].kind===g.kind))fail();
  }else fail();const key=signature(g);if(keys.has(key))fail();keys.set(key,id);
 }
 const combine=(kind,ids)=>{const identity=kind==='and'?0:1,annihilator=1-identity,set=new Set();for(const id of ids){const g=guard(id);if(id===annihilator)return annihilator;if(id===identity)continue;if(g.kind===kind)for(const n of g.operands)set.add(n);else set.add(id);}const operands=[...set].sort((a,b)=>a-b);if(!operands.length)return identity;if(operands.length===1)return operands[0];const found=keys.get(JSON.stringify([kind,operands]));if(found===undefined)fail();return found;};
 for(const b of f.branches){exact(b,['source','condition','then','else','incoming','thenExit','elseExit','outgoing']);range(b.source);range(b.then);if(b.else!==null)range(b.else);node(b.condition);for(const k of ['incoming','thenExit','elseExit','outgoing'])guard(b[k]);const positive=keys.get(JSON.stringify(['predicate',b.condition,true])),negative=keys.get(JSON.stringify(['predicate',b.condition,false]));if(positive===undefined||negative===undefined)fail();combine('and',[b.incoming,positive]);const otherwise=combine('and',[b.incoming,negative]);if(b.else===null&&b.elseExit!==otherwise||b.outgoing!==combine('or',[b.thenExit,b.elseExit]))fail();}
 for(const r of f.returns){exact(r,['source','incoming','results','outgoing']);range(r.source);guard(r.incoming);if(r.outgoing!==1||!Array.isArray(r.results)||r.results.length>64)fail();for(const id of r.results)node(id);}
 for(const r of summary.roots){exact(r,['node','evaluation','guard']);node(r.node);exact(r.guard,['flow']);guard(r.guard.flow);if(r.guard.flow===1||r.evaluation!==(r.guard.flow===0?'always':'conditional'))fail();}
 return [...predicates].sort((a,b)=>a-b);
}
