import { checkRuntimeOperationCancellation, reportRuntimeOperationProgress } from "./operation-ledger.js";
import { createWorkspaceSourceExportResolver } from "./workspace-source-exports.js";
import ts from 'typescript';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { createEcmaProjectResolver } from './ecma-project-resolution.js';
import { resolveEcmaImportCandidates, extractEcmaSymbolFacts, enclosingEcmaSymbol } from './topology-packs.js';
import { sourceContractCandidateId, type SourceContractCandidate, type SourceContractCoordinate } from './source-contract.js';

/** Source dispatch candidates only. A type contract does not prove a deployed
 * service identity, build parity, or execution; those premises remain explicit. */
export function createRpcSourceContractDiscovery(root: string, paths: readonly string[]) {
  const inventory = new Set(paths), resolver = createEcmaProjectResolver(root, paths);
  const sourceExports = createWorkspaceSourceExportResolver(root, paths);
  const files = new Map<string, ts.SourceFile>();
  const completed = new Set<string>();
  let expansionSteps=0;
  const importCache = new Map<string, { candidate:string|null; evidence:string[] }>();
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  // One discovery owns one source snapshot. Retain compact hashes and parsed
  // package facts, not a newly split lockfile for every router operation.
  const evidenceHashes = new Map<string, Promise<string>>();
  const packageProtocols = new Map<string, Promise<boolean>>();
  let trpcLockVersions: Promise<Map<string, string[]>> | undefined;
  const rememberHash = (path: string, body: string) => { if (!evidenceHashes.has(path)) evidenceHashes.set(path, Promise.resolve(hash(body))); };
  function evidenceHash(path: string): Promise<string> {
    let pending = evidenceHashes.get(path);
    if (!pending) { pending = readFile(join(root,path),'utf8').then(hash); evidenceHashes.set(path,pending); }
    return pending;
  }
  function trpcPackage(manifestPath: string, directory: string): Promise<boolean> {
    let pending = packageProtocols.get(manifestPath);
    if (!pending) {
      pending = (async () => {
        const body = await readFile(join(root,manifestPath),'utf8'); rememberHash(manifestPath,body);
        const manifest = JSON.parse(body);
        if (typeof manifest.dependencies?.['@trpc/server'] !== 'string') return false;
        trpcLockVersions ??= (async () => {
          const body = await readFile(join(root,'pnpm-lock.yaml'),'utf8'); rememberHash('pnpm-lock.yaml',body);
          const versions = new Map<string,string[]>(); let inImporters=false,current='',dependency='';
          for (const line of body.split(/\r?\n/u)) {
            if (/^\S/u.test(line)) { inImporters=line==='importers:'; continue; }
            if (!inImporters) continue;
            const importer=/^  (\S.*):$/u.exec(line);
            if (importer) { current=importer[1]!.replace(/^['"]|['"]$/gu,''); dependency=''; continue; }
            const item=/^      (\S.*):$/u.exec(line);
            if (item) { dependency=item[1]!.replace(/^['"]|['"]$/gu,''); continue; }
            if (dependency==='@trpc/server') { const version=/^        version: (.+)$/u.exec(line); if(version) { const found=versions.get(current)??[]; found.push(version[1]!.replace(/^['"]|['"]$/gu,'')); versions.set(current,found); } }
          }
          return versions;
        })();
        const versions=(await trpcLockVersions).get(directory)??[];
        return versions.length===1 && /^11\.\d+\.\d+(?:\(|$)/u.test(versions[0]!);
      })();
      packageProtocols.set(manifestPath,pending);
    }
    return pending;
  }

  async function source(path: string, evidence: Set<string>) {
    if (!inventory.has(path)) return null;
    evidence.add(path);
    let file = files.get(path);
    if (!file) { const body = await readFile(join(root,path),'utf8'); if(body.length > 16_000_000) return null; rememberHash(path,body); file=ts.createSourceFile(path,body,ts.ScriptTarget.Latest,true); files.set(path,file); }
    return file;
  }
  async function imported(path: string, specifier: string, evidence: Set<string>) {
    const key=`${path}\0${specifier}`, cached=importCache.get(key);
    if(cached){for(const item of cached.evidence)evidence.add(item);return cached.candidate;}
    const local = resolveEcmaImportCandidates(path,[{specifier,candidates:[]}],inventory)[0]!;
    let resolution = specifier.startsWith('.') ? null : resolver.resolve(path,specifier);
    if (!specifier.startsWith('.') && !resolution) {
      // A source-only checkout may lack the built/installed package exports.
      // Discovery is additive: this cannot make ordinary analysis fail or
      // silently assert a dist-to-source mapping without compiler evidence.
      try { resolution = await resolver.resolveWorkspace?.(path,specifier,['import']) ?? resolver.resolveType(path,specifier); }
      catch { resolution = resolver.resolveType(path,specifier); }
    }
    for(const item of resolution?.evidenceFiles ?? []) evidence.add(item.path);
    const candidates=resolution?.candidates ?? local.candidates;
    const sourceExport = candidates.length === 0 && !specifier.startsWith(".") ? await sourceExports.resolve(path,specifier) : null;
    for(const item of sourceExport?.evidence ?? [])evidence.add(item);
    const candidate=candidates.length===1 ? candidates[0]! : sourceExport?.candidate ?? null;
    importCache.set(key,{candidate,evidence:[...(resolution?.evidenceFiles??[]).map(item=>item.path),...(sourceExport?.evidence??[])]});
    return candidate;
  }
  type Located = {path:string; node:ts.Node; members?:Map<string,Located|null>};
  type Frame = {values:Map<string,Located>; function?:Located};
  const contractObjects = new Map<string, Promise<{ value: Located | null; evidence: string[] }>>();
  const symbolFacts = new Map<ts.SourceFile, ReturnType<typeof extractEcmaSymbolFacts>>();
  async function contractObject(location: Located, evidence: Set<string>): Promise<Located|null> {
    // Only memoize a root expansion with a fresh recursion set and no local
    // frame. Nested expansion results can depend on their recursion context.
    const key=`${location.path}:${location.node.kind}:${location.node.pos}:${location.node.end}`;
    let pending=contractObjects.get(key);
    if(!pending){pending=(async()=>{const witnesses=new Set<string>();const value=await object(location.path,location.node,witnesses);return{value,evidence:[...witnesses]};})();contractObjects.set(key,pending);}
    const resolved=await pending;for(const path of resolved.evidence)evidence.add(path);return resolved.value;
  }

  async function named(path:string,name:string,evidence:Set<string>,seen:Set<string>, requireExport=false, runtimeOnly=false):Promise<Located|null> {
    const key=`${path}\0${name}\0${requireExport}\0${runtimeOnly}`;if(seen.has(key))return null;seen=new Set(seen).add(key);
    const file=await source(path,evidence);if(!file)return null;
    if(runtimeOnly&&(file as ts.SourceFile & {parseDiagnostics?:readonly ts.Diagnostic[]}).parseDiagnostics?.length)return null;
    const matches:Located[]=[];
    const exported = (node:ts.Node) => !requireExport || (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(item=>item.kind===ts.SyntaxKind.ExportKeyword));
    for(const statement of file.statements){
      if((ts.isFunctionDeclaration(statement)||ts.isTypeAliasDeclaration(statement)||ts.isClassDeclaration(statement))&&statement.name?.text===name&&exported(statement))matches.push({path,node:statement});
      if(ts.isVariableStatement(statement)&&(statement.declarationList.flags & ts.NodeFlags.Const)&&exported(statement))for(const declaration of statement.declarationList.declarations)if(ts.isIdentifier(declaration.name)&&declaration.name.text===name)matches.push({path,node:declaration});
      if(!requireExport&&ts.isImportDeclaration(statement)&&ts.isStringLiteral(statement.moduleSpecifier)){
        const bindings=statement.importClause?.namedBindings;
        if(bindings&&ts.isNamedImports(bindings))for(const binding of bindings.elements)if(binding.name.text===name&&(!runtimeOnly||(!statement.importClause?.isTypeOnly&&!binding.isTypeOnly))){const target=await imported(path,statement.moduleSpecifier.text,evidence);if(target){const found=await named(target,binding.propertyName?.text??binding.name.text,evidence,seen,true,runtimeOnly);if(found)matches.push(found);}}
      }
      if(ts.isExportDeclaration(statement)&&!statement.moduleSpecifier&&statement.exportClause&&ts.isNamedExports(statement.exportClause)){for(const item of statement.exportClause.elements)if(item.name.text===name&&(!runtimeOnly||(!statement.isTypeOnly&&!item.isTypeOnly))){const found=await named(path,item.propertyName?.text??item.name.text,evidence,seen,false,runtimeOnly);if(found)matches.push(found);}}
      if(ts.isExportDeclaration(statement)&&statement.moduleSpecifier&&ts.isStringLiteral(statement.moduleSpecifier)){
        const clause=statement.exportClause;
        if((!runtimeOnly||!statement.isTypeOnly)&&(!clause||ts.isNamedExports(clause))){
          const aliases=clause?clause.elements.filter(item=>item.name.text===name&&(!runtimeOnly||!item.isTypeOnly)).map(item=>item.propertyName?.text??item.name.text):[name];
          for(const alias of aliases){const target=await imported(path,statement.moduleSpecifier.text,evidence);if(target){const found=await named(target,alias,evidence,seen,true,runtimeOnly);if(found)matches.push(found);}}
        }
      }
    }
    const unique=[...new Map(matches.map(item=>[`${item.path}:${item.node.pos}`,item])).values()];return unique.length===1?unique[0]!:null;
  }
  function unwrap(node:ts.Node):ts.Node {while(ts.isParenthesizedExpression(node)||ts.isAsExpression(node)||ts.isNonNullExpression(node)||ts.isSatisfiesExpression(node))node=node.expression;return node;}
  function returned(node:ts.Node):ts.Node|null {
    if(ts.isVariableDeclaration(node))return node.initializer??null;
    if(ts.isTypeAliasDeclaration(node))return node.type;
    if(ts.isFunctionDeclaration(node)||ts.isFunctionExpression(node)||ts.isArrowFunction(node)){
      if(!node.body)return null;if(!ts.isBlock(node.body))return node.body;
      const returns:ts.ReturnStatement[]=[];const walk=(n:ts.Node)=>{if(n!==node.body&&ts.isFunctionLike(n))return;if(ts.isReturnStatement(n))returns.push(n);ts.forEachChild(n,walk);};walk(node.body);
      return returns.length===1?returns[0]!.expression??null:null;
    }return null;
  }
  async function clientType(path:string,node:ts.Node,evidence:Set<string>,seen=new Set<string>()):Promise<Located|null>{
    node=unwrap(node);const key=`${path}:${node.kind}:${node.pos}:${node.end}:client`;if(seen.has(key))return null;seen=new Set(seen).add(key);
    if(ts.isIdentifier(node)){const file=await source(path,evidence);if(!file)return null;let shadowed=false;const bindingName=node.text;const inspect=(item:ts.Node)=>{if(ts.isParameter(item)&&ts.isIdentifier(item.name)&&item.name.text===bindingName)shadowed=true;if(ts.isVariableDeclaration(item)&&ts.isIdentifier(item.name)&&item.name.text===bindingName&&!ts.isSourceFile(item.parent?.parent?.parent))shadowed=true;ts.forEachChild(item,inspect);};inspect(file);if(shadowed)return null;const found=await named(path,node.text,evidence,new Set());if(!found)return null;const value=returned(found.node);return value?clientType(found.path,value,evidence,seen):null;}
    if(ts.isConditionalExpression(node)){const left=unwrap(node.whenTrue),right=unwrap(node.whenFalse);if(left.kind===ts.SyntaxKind.NullKeyword)return clientType(path,right,evidence,seen);if(right.kind===ts.SyntaxKind.NullKeyword)return clientType(path,left,evidence,seen);return null;}
    if(!ts.isCallExpression(node)||!ts.isIdentifier(node.expression))return null;
    const file=await source(path,evidence);if(!file)return null;
    const protocol=file.statements.some(statement=>ts.isImportDeclaration(statement)&&ts.isStringLiteral(statement.moduleSpecifier)&&statement.moduleSpecifier.text==='@trpc/client'&&statement.importClause?.namedBindings&&ts.isNamedImports(statement.importClause.namedBindings)&&statement.importClause.namedBindings.elements.some(binding=>binding.name.text===(node as ts.CallExpression).expression.getText(file)&&['createTRPCClient','createTRPCProxyClient'].includes(binding.propertyName?.text??binding.name.text)));
    if(protocol){const type=node.typeArguments?.[0];return type&&ts.isTypeReferenceNode(type)&&ts.isIdentifier(type.typeName)?named(path,type.typeName.text,evidence,new Set()):null;}
    const factory=await named(path,node.expression.text,evidence,new Set());const value=factory&&returned(factory.node);return factory&&value?clientType(factory.path,value,evidence,seen):null;
  }
  function mutatedBinding(node:ts.Node,name:string):boolean {
    let mutated=false;const base=(value:ts.Node):ts.Node=>{while(ts.isPropertyAccessExpression(value)||ts.isElementAccessExpression(value))value=value.expression;return value;};
    const visit=(item:ts.Node)=>{if(ts.isBinaryExpression(item)&&item.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&item.operatorToken.kind<=ts.SyntaxKind.LastAssignment){const target=base(item.left);if(ts.isIdentifier(target)&&target.text===name)mutated=true;}if(ts.isPrefixUnaryExpression(item)||ts.isPostfixUnaryExpression(item)){if(item.operator===ts.SyntaxKind.PlusPlusToken||item.operator===ts.SyntaxKind.MinusMinusToken){const target=base(item.operand);if(ts.isIdentifier(target)&&target.text===name)mutated=true;}}ts.forEachChild(item,visit);};visit(node);return mutated;
  }
  async function localValue(path:string,name:string,evidence:Set<string>,frame:Frame):Promise<Located|null>{
    if(frame.function&&frame.values.has(name)&&mutatedBinding(frame.function.node,name))return null;
    if(frame.values.has(name))return frame.values.get(name)!;
    if(frame.function){const declarations:ts.VariableDeclaration[]=[];const visit=(n:ts.Node)=>{if(n!==frame.function!.node&&ts.isFunctionLike(n))return;if(ts.isVariableDeclaration(n)&&ts.isIdentifier(n.name)&&n.name.text===name&&ts.isVariableDeclarationList(n.parent)&&(n.parent.flags&ts.NodeFlags.Const))declarations.push(n);ts.forEachChild(n,visit);};visit(frame.function.node);if(declarations.length===1){const declaration=declarations[0]!;if(mutatedBinding(frame.function.node,name)&&!(declaration.initializer&&ts.isObjectLiteralExpression(declaration.initializer)&&declaration.initializer.properties.length===0))return null;return{path:frame.function.path,node:declaration};}if(declarations.length)return null;}
    return named(path,name,evidence,new Set());
  }
  async function stringValue(path:string,node:ts.Node,evidence:Set<string>,values:Map<string,string>,seen=new Set<string>()):Promise<string|null>{
    node=unwrap(node);if(ts.isStringLiteral(node))return node.text;if(ts.isNumericLiteral(node))return node.text;if(ts.isIdentifier(node))return values.get(node.text)??null;
    if(ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.PlusToken){const a=await stringValue(path,node.left,evidence,values,seen),b=await stringValue(path,node.right,evidence,values,seen);return a===null||b===null?null:a+b;}
    if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)){const value=await stringValue(path,node.expression.expression,evidence,values,seen);if(value===null)return null;const args=await Promise.all(node.arguments.map(n=>stringValue(path,n,evidence,values,seen)));if(args.some(v=>v===null))return null;switch(node.expression.name.text){case 'toLowerCase':return args.length===0?value.toLowerCase():null;case 'toUpperCase':return args.length===0?value.toUpperCase():null;case 'charAt':return args.length===1&&/^\d+$/u.test(args[0]!)?value.charAt(Number(args[0])):null;case 'slice':return args.length===1&&/^\d+$/u.test(args[0]!)?value.slice(Number(args[0])):null;default:return null;}}
    if(ts.isCallExpression(node)&&ts.isIdentifier(node.expression)){const fn=await named(path,node.expression.text,evidence,new Set());if(!fn||!ts.isFunctionDeclaration(fn.node)||fn.node.parameters.length!==node.arguments.length)return null;const key=`${fn.path}:${fn.node.pos}:string`;if(seen.has(key))return null;const args=await Promise.all(node.arguments.map(n=>stringValue(path,n,evidence,values,seen)));if(args.some(v=>v===null))return null;const bindings=new Map<string,string>();for(const [index,param]of fn.node.parameters.entries()){if(!ts.isIdentifier(param.name))return null;bindings.set(param.name.text,args[index]!);}const value=returned(fn.node);return value?stringValue(fn.path,value,evidence,bindings,new Set(seen).add(key)):null;}
    return null;
  }
  async function generatedKeys(path:string,variable:ts.VariableDeclaration,evidence:Set<string>,frame:Frame,seen:Set<string>):Promise<Located|null>{
    if(!frame.function||!ts.isIdentifier(variable.name))return null;const name=variable.name.text, loops:ts.ForOfStatement[]=[], writes:ts.ElementAccessExpression[]=[];let unsafe=false;
    const visit=(n:ts.Node)=>{if(ts.isIdentifier(n)&&n.text===name&&n!==variable.name){const parent=n.parent;const element=ts.isElementAccessExpression(parent)&&parent.expression===n;const returnedRecord=ts.isCallExpression(parent)&&parent.arguments.includes(n)&&ts.isPropertyAccessExpression(parent.expression)&&parent.expression.name.text==='router';if(!element&&!returnedRecord)unsafe=true;}if(ts.isForOfStatement(n))loops.push(n);if(ts.isElementAccessExpression(n)&&ts.isIdentifier(n.expression)&&n.expression.text===name){if(!ts.isBinaryExpression(n.parent)||n.parent.left!==n||n.parent.operatorToken.kind!==ts.SyntaxKind.EqualsToken)unsafe=true;else writes.push(n);}if(ts.isCallExpression(n)&&n.arguments.some(a=>ts.isIdentifier(a)&&a.text===name)&&!(ts.isPropertyAccessExpression(n.expression)&&n.expression.name.text==='router'))unsafe=true;ts.forEachChild(n,visit);};visit(frame.function.node);
    if(unsafe||!writes.length)return null;const members=new Map<string,Located|null>();
    for(const write of writes){const loop=loops.find(l=>write.pos>=l.statement.pos&&write.end<=l.statement.end);if(!loop||!ts.isVariableDeclarationList(loop.initializer)||loop.initializer.declarations.length!==1)return null;const iterator=loop.initializer.declarations[0]!.name;if(!ts.isIdentifier(iterator)||!ts.isCallExpression(loop.expression)||!ts.isPropertyAccessExpression(loop.expression.expression)||loop.expression.expression.expression.getText()!=='Object'||loop.expression.expression.name.text!=='keys'||loop.expression.arguments.length!==1)return null;
      const input=await object(path,loop.expression.arguments[0]!,evidence,seen,frame);if(!input?.members)return null;
      for(const key of input.members.keys()){const output=await stringValue(path,write.argumentExpression,evidence,new Map([[iterator.text,key]]));if(output===null)return null;members.set(output,null);}
    }
    return {path,node:variable,members};
  }
  async function trpcOperation(path:string,node:ts.Node,evidence:Set<string>,seen=new Set<string>(),operation="mergeRouters",frame:Frame={values:new Map()}):Promise<boolean>{
    node=unwrap(node);const key=`${path}:${node.kind}:${node.pos}:${node.end}:merge`;if(seen.has(key))return false;seen=new Set(seen).add(key);
    if(ts.isIdentifier(node)){const value=await named(path,node.text,evidence,new Set());if(!value)return false;const expression=returned(value.node);return expression?trpcOperation(value.path,expression,evidence,seen,operation,frame):false;}
    if(!ts.isPropertyAccessExpression(node)||node.name.text!==operation||!ts.isIdentifier(node.expression))return false;
    const owner=await localValue(path,node.expression.text,evidence,frame);const initialization=owner&&returned(owner.node);if(!owner||!initialization)return false;
    let base:ts.Node=initialization;while(ts.isCallExpression(base)||ts.isPropertyAccessExpression(base))base=ts.isCallExpression(base)?base.expression:base.expression;
    if(!ts.isIdentifier(base))return false;
    let directory=dirname(owner.path);let manifestPath:string|null=null;
    while(true){const candidate=directory==='.'?'package.json':`${directory}/package.json`;if(inventory.has(candidate)){manifestPath=candidate;break;}if(directory==='.')break;directory=dirname(directory);}
    if(!manifestPath||!inventory.has('pnpm-lock.yaml'))return false;
    if(!await trpcPackage(manifestPath,directory))return false;
    evidence.add(manifestPath);evidence.add('pnpm-lock.yaml');
    const file=await source(owner.path,evidence);return !!file?.statements.some(statement=>ts.isImportDeclaration(statement)&&ts.isStringLiteral(statement.moduleSpecifier)&&statement.moduleSpecifier.text==='@trpc/server'&&statement.importClause?.namedBindings&&ts.isNamedImports(statement.importClause.namedBindings)&&statement.importClause.namedBindings.elements.some(item=>item.name.text===(base as ts.Identifier).text&&(item.propertyName?.text??item.name.text)==='initTRPC'));
  }
  async function object(path:string,node:ts.Node,evidence:Set<string>,seen=new Set<string>(),frame:Frame={values:new Map()}):Promise<Located|null>{
    checkRuntimeOperationCancellation();
    if(++expansionSteps%256===0)await reportRuntimeOperationProgress("graph:rpc-contract-discovery");
    node=unwrap(node);if(ts.isAwaitExpression(node))node=unwrap(node.expression);const key=`${path}:${node.kind}:${node.pos}:${node.end}:object:${[...frame.values].map(([name,value])=>`${name}=${value.path}:${value.node.pos}`).join(";")}`;if(seen.has(key))return null;seen=new Set(seen).add(key);
    if(ts.isObjectLiteralExpression(node)){const members=new Map<string,Located|null>();for(const property of node.properties){if((!ts.isPropertyAssignment(property)&&!ts.isShorthandPropertyAssignment(property))||(!ts.isIdentifier(property.name)&&!ts.isStringLiteral(property.name)))return null;const name=property.name.text;if(members.has(name))return null;members.set(name,{path,node:ts.isPropertyAssignment(property)?property.initializer:property.name});}return{path,node,members};}
    if(ts.isTypeAliasDeclaration(node)||ts.isVariableDeclaration(node)){if(ts.isVariableDeclaration(node)&&node.initializer&&ts.isObjectLiteralExpression(node.initializer)&&node.initializer.properties.length===0&&frame.function){return generatedKeys(path,node,evidence,frame,seen);}const value=returned(node);return value?object(path,value,evidence,seen,frame):null;}
    if(ts.isTypeQueryNode(node)&&ts.isIdentifier(node.exprName)){const value=await localValue(path,node.exprName.text,evidence,frame);return value?object(value.path,value.node,evidence,seen,frame):null;}
    if(ts.isIdentifier(node)){const value=await localValue(path,node.text,evidence,frame);return value?object(value.path,value.node,evidence,seen,frame):null;}
    if(ts.isPropertyAccessExpression(node)){const parent=await object(path,node.expression,evidence,seen,frame),member=parent?.members?.get(node.name.text);return member?object(member.path,member.node,evidence,seen,frame):null;}
    if(ts.isNewExpression(node)&&ts.isIdentifier(node.expression)&&!node.arguments?.length){
      const declaration=await named(path,node.expression.text,evidence,new Set());if(!declaration||!ts.isClassDeclaration(declaration.node)||declaration.node.heritageClauses?.some(item=>item.token===ts.SyntaxKind.ExtendsKeyword)||declaration.node.members.some(ts.isConstructorDeclaration))return null;
      const members=new Map<string,Located|null>();for(const member of declaration.node.members){if(!ts.isPropertyDeclaration(member)||!member.initializer||(!ts.isIdentifier(member.name)&&!ts.isStringLiteral(member.name))||ts.getModifiers(member)?.some(item=>item.kind===ts.SyntaxKind.StaticKeyword))return null;members.set(member.name.text,{path:declaration.path,node:member.initializer});}return{path:declaration.path,node:declaration.node,members};
    }
    if(!ts.isCallExpression(node))return null;
    if(await trpcOperation(path,node.expression,evidence,new Set(),"mergeRouters",frame)){const members=new Map<string,Located|null>();for(const arg of node.arguments){const peer=await object(path,arg,evidence,seen,frame);if(!peer?.members)return null;for(const [name,value]of peer.members){if(members.has(name))return null;members.set(name,value);}}return {path,node,members};}
    if(ts.isIdentifier(node.expression)){const fn=await localValue(path,node.expression.text,evidence,frame);if(fn&&(ts.isFunctionDeclaration(fn.node)||ts.isFunctionExpression(fn.node)||ts.isArrowFunction(fn.node))){const next:Frame={values:new Map(),function:fn};for(const [index,param]of fn.node.parameters.entries()){if(!ts.isIdentifier(param.name))return null;const arg=node.arguments[index];if(arg){let value:Located={path,node:arg};if(ts.isIdentifier(arg)){const bound=await localValue(path,arg.text,evidence,frame);if(bound)value=bound;}next.values.set(param.name.text,value);}}const value=returned(fn.node);return value?object(fn.path,value,evidence,seen,next):null;}}
    // Only a pinned protocol router constructor can preserve an argument
    // record without an inspected local return body. Arbitrary one-argument
    // transforms cannot be treated as identity functions.
    if(node.arguments.length===1&&await trpcOperation(path,node.expression,evidence,new Set(),"router",frame))return object(path,node.arguments[0]!,evidence,seen,frame);
    return null;
  }
  function coordinate(path:string,node:ts.Node):SourceContractCoordinate|null{
    const file=files.get(path)!;const start=file.getLineAndCharacterOfPosition(node.getStart(file)).line+1,end=file.getLineAndCharacterOfPosition(node.end).line+1;
    const owner=enclosingEcmaSymbol(node);
    let facts=symbolFacts.get(file);if(!facts){facts=extractEcmaSymbolFacts(path,file.text);symbolFacts.set(file,facts);}if(facts.analysisGaps.length)return null;
    const symbols=facts.symbols.filter(item=>item.name===owner&&item.callableBody&&item.startLine<=start&&item.endLine>=end);
    if(!symbols[0])return null;const symbol=symbols[0];return {path,symbol:symbol.name,sha256:hash(file.text),startLine:start,endLine:end};
  }
  return {
    dispose:()=>resolver.dispose?.(),
    async resolveImportedCallable(path:string,specifier:string,name:string):Promise<{path:string;symbol:string;evidence:string[]}|null>{
      const evidence=new Set<string>([path]);
      const target=await imported(path,specifier,evidence);
      const found=target&&await named(target,name,evidence,new Set(),true,true);
      if(!found||!ts.isFunctionDeclaration(found.node)||!found.node.body||!found.node.name)return null;
      const functionName=found.node.name.text;
      const facts=extractEcmaSymbolFacts(found.path,files.get(found.path)!.text);
      if(facts.analysisGaps.length||!facts.symbols.some(s=>s.name===functionName&&s.callableBody))return null;
      return {path:found.path,symbol:found.node.name.text,evidence:[...evidence].sort()};
    },
    async discover(seeds:readonly string[]):Promise<SourceContractCandidate[]>{
      const result:SourceContractCandidate[]=[];
      for(const path of seeds){checkRuntimeOperationCancellation();if(completed.has(path))continue;await reportRuntimeOperationProgress("graph:rpc-contract-discovery");completed.add(path);const file=await source(path,new Set());if(!file)continue;
        const calls:ts.CallExpression[]=[];const walk=(node:ts.Node)=>{if(ts.isCallExpression(node))calls.push(node);ts.forEachChild(node,walk);};walk(file);
        let inspectedCalls=0;
        for(const call of calls){
          checkRuntimeOperationCancellation();
          if(++inspectedCalls%64===0)await reportRuntimeOperationProgress("graph:rpc-contract-discovery");
          let expression=call.expression;const route:string[]=[];while(ts.isPropertyAccessExpression(expression)){route.unshift(expression.name.text);expression=expression.expression;}
          if(!ts.isIdentifier(expression)||route.length<2||!['query','mutate','subscribe'].includes(route.pop()!))continue;
          const evidence=new Set<string>([path]);const contract=await clientType(path,expression,evidence);if(!contract)continue;
          let target=await contractObject(contract,evidence);
          for(const [routeIndex,name] of route.entries()){target=target?.members?.get(name)??null;if(!target)break;if(routeIndex<route.length-1)target=await object(target.path,target.node,evidence);}
          if(!target)continue;let handler=unwrap(target.node);if(ts.isIdentifier(handler)){const found=await named(target.path,handler.text,evidence,new Set());if(!found)continue;target=found;handler=unwrap(returned(found.node)??found.node);}
          if(!ts.isCallExpression(handler)||!ts.isPropertyAccessExpression(handler.expression)||!['query','mutation','subscription'].includes(handler.expression.name.text)||handler.arguments.length!==1)continue;
          let callback:ts.Node=handler.arguments[0]!;if(ts.isIdentifier(callback)){const namedHandler=await named(target.path,callback.text,evidence,new Set());if(!namedHandler)continue;target=namedHandler;callback=namedHandler.node;}
          if(!ts.isArrowFunction(callback)&&!ts.isFunctionExpression(callback)&&!ts.isFunctionDeclaration(callback))continue;
          const caller=coordinate(path,call),callee=coordinate(target.path,callback);if(!caller||!callee)continue;
          const inputs=[];for(const evidencePath of [...evidence].sort()){inputs.push({path:evidencePath,sha256:await evidenceHash(evidencePath)});}
          const body:Omit<SourceContractCandidate,'id'>={schemaVersion:1,adapter:'typescript-trpc-source-factory@1',contractSha256:hash(JSON.stringify({route,inputs})),caller,target:callee,evidence:inputs,unresolved:['build-parity','service-identity']};result.push({...body,id:sourceContractCandidateId(body)});
        }
      }return [...new Map(result.map(item=>[item.id,item])).values()];
    },
  };
}
