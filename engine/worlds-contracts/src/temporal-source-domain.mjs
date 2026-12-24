import {assuranceDigest} from './assurance-json.mjs';

// A deliberately finite source domain. Values are classified by lexical binding,
// never by a property name alone. Unknown source remains an explicit frontier.
export function analyzeTemporalSourceDomain(program,{plan,controls}) {
  const acceptedCalls=new Set(),visitedCalls=new Set(),findings=[],seen=new Set();
  const json=Object.freeze({kind:'json'}),unknown=Object.freeze({kind:'unknown'}),promise=Object.freeze({kind:'promise'}),handle=Object.freeze({kind:'timer-handle'});
  const issue=(node,kind='unproven-source-semantics')=>{const key=kind+':'+node.start+':'+node.end;if(!seen.has(key)){seen.add(key);findings.push({node,kind});}return unknown;};
  class Scope {constructor(parent=null){this.parent=parent;this.values=new Map();}find(name){return this.values.has(name)?this:this.parent?.find(name);}get(name){return this.find(name)?.values.get(name);}declare(name,value=unknown){this.values.set(name,value);}}
  const global=new Scope(),exports=new Map(),ports=new Map((controls.ports??[]).map(p=>[p.id,p]));
  const unwrap=n=>n?.type==='ExportNamedDeclaration'?n.declaration:n;
  const declare=(nodes,scope)=>{for(const raw of nodes){const n=unwrap(raw);if(!n)continue;if(n.type==='VariableDeclaration')for(const d of n.declarations){if(d.id.type==='Identifier'){if(scope.values.has(d.id.name))issue(d,'duplicate-lexical-binding');scope.declare(d.id.name);}else issue(d.id);}if(['FunctionDeclaration','ClassDeclaration'].includes(n.type)&&n.id){if(scope.values.has(n.id.name))issue(n,'duplicate-lexical-binding');scope.declare(n.id.name,{kind:'source-function',node:n});}}};
  declare(program.body,global);
  for(const raw of program.body)if(raw.type==='ExportNamedDeclaration'&&raw.declaration?.type==='FunctionDeclaration')exports.set(raw.declaration.id.name,raw.declaration);
  const calls=plan.steps.flatMap(s=>s.op==='parallel'?s.lanes:s.op==='call-export'?[s]:[]),byExport=new Map();
  for(const call of calls){const list=byExport.get(call.exportName)??[];list.push(call);byExport.set(call.exportName,list);}
  const property=n=>!n.computed&&n.property?.type==='Identifier'?n.property.name:null;
  const accepted=(node,value)=>{acceptedCalls.add(node);return value;};
  const same=(a,b)=>a?.kind===b?.kind&&(a?.kind!=='control'||a.id===b.id);
  const intrinsic=(node,name,scope)=>node?.type==='Identifier'&&node.name===name&&!scope.find(name);
  const callback=(node,scope,parameters)=>{
    if(!node||!['ArrowFunctionExpression','FunctionExpression'].includes(node.type)||node.async||node.generator||node.params.length!==parameters.length||node.params.some(p=>p.type!=='Identifier'))return issue(node??program,'unproven-callback-binding');
    const local=new Scope(scope);node.params.forEach((p,i)=>local.declare(p.name,parameters[i]));
    const returns=[];if(node.body.type==='BlockStatement')block(node.body,local,returns);else returns.push(expr(node.body,local));
    return returns.every(v=>v.kind==='json')?json:issue(node,'unproven-callback-result');
  };
  const expr=(node,scope)=>{
    if(!node)return json;
    switch(node.type){
      case 'StringLiteral':case 'NumericLiteral':case 'BooleanLiteral':case 'NullLiteral':return json;
      case 'Identifier':{const value=scope.get(node.name);if(value)return value;if(node.name==='undefined')return json;return issue(node,'unbound-source-value');}
      case 'ObjectExpression':{let ok=true;for(const p of node.properties){if(p.type!=='ObjectProperty'||p.computed||p.method||expr(p.value,scope).kind!=='json'){issue(p);ok=false;}}return ok?json:unknown;}
      case 'ArrayExpression':{const values=node.elements.map(n=>n?expr(n,scope):json);return {kind:'array',values};}
      case 'MemberExpression':{const base=expr(node.object,scope),name=property(node);if(base.kind==='abort'&&name==='aborted')return json;if(base.kind==='json'){if(node.computed&&expr(node.property,scope).kind!=='json')return issue(node);return json;}return issue(node,'unproven-member-read');}
      case 'AwaitExpression':{const value=expr(node.argument,scope);return ['promise','json'].includes(value.kind)?json:issue(node,'unproven-await-source');}
      case 'UnaryExpression':{const value=expr(node.argument,scope);return value.kind==='json'&&node.operator!=='delete'?json:issue(node);}
      case 'BinaryExpression':case 'LogicalExpression':{const a=expr(node.left,scope),b=expr(node.right,scope);return a.kind==='json'&&b.kind==='json'?json:issue(node);}
      case 'ConditionalExpression':{const t=expr(node.test,scope),a=expr(node.consequent,scope),b=expr(node.alternate,scope);return t.kind==='json'&&same(a,b)?a:issue(node);}
      case 'AssignmentExpression':{
        const value=expr(node.right,scope);
        if(node.left.type!=='Identifier')return issue(node,'unproven-binding-write');
        const owner=scope.find(node.left.name),old=owner?.get(node.left.name);if(!owner)return issue(node,'unbound-binding-write');
        // Control/abort/resolve parameters cannot be rebound and retain authority.
        if(['control','abort','resolve','promise','source-function'].includes(old?.kind)){owner.values.set(node.left.name,unknown);return issue(node,'rebound-controlled-binding');}
        if(node.operator!=='='&&(old?.kind!=='json'||value.kind!=='json'))return issue(node);
        owner.values.set(node.left.name,value);return value;
      }
      case 'UpdateExpression':{if(node.argument.type!=='Identifier'||scope.get(node.argument.name)?.kind!=='json')return issue(node,'unproven-binding-write');return json;}
      case 'CallExpression':case 'NewExpression':{
        visitedCalls.add(node);const callee=node.callee;
        if(node.type==='NewExpression'&&intrinsic(callee,'Promise',scope)&&node.arguments.length===1){const value=callback(node.arguments[0],scope,[{kind:'resolve'}]);return value.kind==='json'?accepted(node,promise):issue(node,'unproven-call-scheduling');}
        if(node.type==='CallExpression'&&intrinsic(callee,'setTimeout',scope)&&node.arguments.length===2&&node.arguments[1].type==='NumericLiteral'){
          const result=callback(node.arguments[0],scope,[]);return result.kind==='json'?accepted(node,handle):issue(node,'unproven-call-scheduling');
        }
        if(node.type==='CallExpression'&&intrinsic(callee,'clearTimeout',scope)&&node.arguments.length===1){const value=expr(node.arguments[0],scope);return value.kind==='timer-handle'?accepted(node,json):issue(node,'unproven-timer-handle');}
        if(node.type==='CallExpression'&&callee.type==='Identifier'&&scope.get(callee.name)?.kind==='resolve'&&node.arguments.length===1){return expr(node.arguments[0],scope).kind==='json'?accepted(node,json):issue(node,'unproven-promise-resolution');}
        if(node.type==='CallExpression'&&callee.type==='MemberExpression'){
          const name=property(callee);
          if(intrinsic(callee.object,'Promise',scope)&&name==='race'&&node.arguments.length===1){const values=expr(node.arguments[0],scope);return values.kind==='array'&&values.values.length>0&&values.values.every(v=>v.kind==='promise')?accepted(node,promise):issue(node,'unproven-promise-input');}
          const base=expr(callee.object,scope);
          if(base.kind==='control'){
            const operations=ports.get(base.id)?.operations,operation=operations&&Object.hasOwn(operations,name)?operations[name]:undefined;const args=node.arguments.map(n=>expr(n,scope));
            return operation&&args.every(v=>v.kind==='json')?accepted(node,operation.mode==='async'?promise:json):issue(node,'unproven-control-operation');
          }
          if(base.kind==='promise'&&name==='then'&&node.arguments.length===1){return callback(node.arguments[0],scope,[json]).kind==='json'?accepted(node,promise):issue(node,'unproven-promise-callback');}
          if(base.kind==='abort'&&name==='addEventListener'&&node.arguments.length===3&&node.arguments[0].type==='StringLiteral'&&node.arguments[0].value==='abort'){
            const opts=node.arguments[2];const exact=opts.type==='ObjectExpression'&&opts.properties.length===1&&opts.properties[0].type==='ObjectProperty'&&!opts.properties[0].computed&&opts.properties[0].key.name==='once'&&opts.properties[0].value.type==='BooleanLiteral'&&opts.properties[0].value.value;
            return exact&&callback(node.arguments[1],scope,[]).kind==='json'?accepted(node,json):issue(node,'unproven-abort-listener');
          }
        }
        // Inspect unknown call operands too, but never grant an unknown callback authority.
        for(const arg of node.arguments)if(!['ArrowFunctionExpression','FunctionExpression'].includes(arg.type))expr(arg,scope);
        return issue(node,'unproven-call-scheduling');
      }
      default:return issue(node);
    }
  };
  const statement=(n,scope,returns)=>{
    if(!n)return;
    switch(n.type){
      case 'BlockStatement':return block(n,new Scope(scope),returns);
      case 'VariableDeclaration':for(const d of n.declarations){if(d.id.type!=='Identifier'){issue(d);continue;}scope.values.set(d.id.name,d.init?expr(d.init,scope):unknown);}return;
      case 'ExpressionStatement':expr(n.expression,scope);return;
      case 'ReturnStatement':{const value=expr(n.argument,scope);returns.push(value);if(!['json','promise'].includes(value.kind))issue(n,'unproven-return-assimilation');return;}
      case 'ThrowStatement':if(expr(n.argument,scope).kind!=='json')issue(n);return;
      case 'IfStatement':if(expr(n.test,scope).kind!=='json')issue(n.test);statement(n.consequent,scope,returns);statement(n.alternate,scope,returns);return;
      case 'TryStatement':statement(n.block,scope,returns);if(n.handler){const child=new Scope(scope);if(n.handler.param){if(n.handler.param.type==='Identifier')child.declare(n.handler.param.name,json);else issue(n.handler.param);}statement(n.handler.body,child,returns);}statement(n.finalizer,scope,returns);return;
      case 'EmptyStatement':return;
      case 'FunctionDeclaration':return; // A reference/call to this unanalysed body stays open.
      default:issue(n,['WhileStatement','DoWhileStatement','ForStatement','ForInStatement','ForOfStatement'].includes(n.type)?'unbounded-control-flow':'unproven-source-semantics');
    }
  };
  const block=(node,scope,returns)=>{declare(node.body,scope);for(const n of node.body)statement(n,scope,returns);};
  // Initialization executes even when its declared export is not selected.
  for(const raw of program.body){const n=unwrap(raw);if(n&&n.type!=='FunctionDeclaration')statement(n,global,[]);}
  for(const [name,invocations]of byExport){
    const fn=exports.get(name);if(!fn){issue(program,'unresolved-selected-export');continue;}
    const local=new Scope(global);
    fn.params.forEach((p,index)=>{
      if(p.type!=='Identifier'){issue(p);return;}
      const values=invocations.map(call=>{const arg=call.arguments[index];if(call.abortSignalArgument===index)return {kind:'abort'};if(arg&&typeof arg==='object'&&!Array.isArray(arg)&&Object.keys(arg).length===1&&typeof arg.$control==='string')return ports.has(arg.$control)?{kind:'control',id:arg.$control}:issue(p,'unavailable-control-binding');const containsControl=v=>!!v&&typeof v==='object'&&(Object.hasOwn(v,'$control')||Object.values(v).some(containsControl));return containsControl(arg)?issue(p,'nested-control-binding-unproven'):json;});
      local.declare(p.name,values.every(v=>same(v,values[0]))?values[0]:issue(p,'inconsistent-invocation-binding'));
    });
    if(fn.generator)issue(fn,'generator-scheduling-unproven');block(fn.body,local,[]);
  }
  return {acceptedCalls,visitedCalls,findings,selection:{planDigest:assuranceDigest(plan),controlsDigest:assuranceDigest(controls),exports:[...byExport.keys()].sort()}};
}
