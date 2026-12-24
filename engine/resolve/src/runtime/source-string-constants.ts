import {readFile} from 'node:fs/promises';
import {join,posix} from 'node:path';
import ts from 'typescript';
import {createWorkspaceSourceExportResolver} from './workspace-source-exports.js';

/** Read-only source evaluation: strings, const aliases and concatenation only.
 * No module is executed and ambiguous exports or runtime values stay unknown. */
export function createSourceStringResolver(root:string, paths:readonly string[]) {
 const inventory=new Set(paths), workspace=createWorkspaceSourceExportResolver(root,paths);
 const sources=new Map<string,Promise<ts.SourceFile|null>>();
 const source=(path:string)=>{let p=sources.get(path);if(!p){p=readFile(join(root,path),'utf8').then(body=>ts.createSourceFile(path,body,ts.ScriptTarget.Latest,true)).catch(()=>null);sources.set(path,p);}return p;};
 const targets=new Map<string,Promise<string|null>>();
 function target(path:string,specifier:string):Promise<string|null>{const key=path+'\0'+specifier;let pending=targets.get(key);if(!pending){pending=resolveTarget(path,specifier);targets.set(key,pending);}return pending;}
 async function resolveTarget(path:string,specifier:string):Promise<string|null>{
  if(!specifier.startsWith('.')){try{return (await workspace.resolve(path,specifier))?.candidate??null;}catch{return null;}}
  const base=posix.normalize(posix.join(posix.dirname(path),specifier));if(base.startsWith('../'))return null;
  const options=[base,...(/\.js$/u.test(base)?[base.slice(0,-3)+'.ts',base.slice(0,-3)+'.tsx']:[]),...(!posix.extname(base)?['.ts','.tsx','.js','/index.ts','/index.js'].map(x=>base+x):[])].filter(p=>inventory.has(p));
  return [...new Set(options)].length===1?options[0]!:null;
 }
 async function exportsName(path:string,name:string,seen:Set<string>):Promise<boolean|null>{
  if(seen.has(path)||seen.size>64)return null;seen=new Set(seen).add(path);const sf=await source(path);if(!sf)return null;let found=false;
  for(const s of sf.statements){
   if(ts.isVariableStatement(s)&&s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)&&s.declarationList.declarations.some(d=>ts.isIdentifier(d.name)&&d.name.text===name))return true;
   if((ts.isFunctionDeclaration(s)||ts.isClassDeclaration(s))&&s.name?.text===name&&s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword))return true;
   if(ts.isExportDeclaration(s)&&!s.isTypeOnly){
    if(s.exportClause&&ts.isNamedExports(s.exportClause)&&s.exportClause.elements.some(e=>!e.isTypeOnly&&e.name.text===name))return true;
    if(!s.exportClause&&s.moduleSpecifier&&ts.isStringLiteralLike(s.moduleSpecifier)){const p=await target(path,s.moduleSpecifier.text);if(!p)return null;const has=await exportsName(p,name,seen);if(has===null)return null;if(has){if(found)return null;found=true;}}
   }
  }return found;
 }
 async function value(path:string,name:string,exported:boolean,seen:Set<string>):Promise<string|null>{
  const key=`${path}:${exported}:${name}`;if(seen.has(key)||seen.size>64)return null;seen=new Set(seen).add(key);const sf=await source(path);if(!sf)return null;
  const candidates:Array<()=>Promise<string|null>>=[];
  for(const s of sf.statements){
   if(ts.isVariableStatement(s)&&(!exported||s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)))for(const d of s.declarationList.declarations)if(ts.isIdentifier(d.name)&&d.name.text===name){if(!(s.declarationList.flags&ts.NodeFlags.Const)||!d.initializer)return null;candidates.push(()=>expression(path,d.initializer!,seen));}
   if(!exported&&ts.isImportDeclaration(s)&&ts.isStringLiteralLike(s.moduleSpecifier)&&s.importClause&&!s.importClause.isTypeOnly&&s.importClause.namedBindings&&ts.isNamedImports(s.importClause.namedBindings))for(const b of s.importClause.namedBindings.elements)if(b.name.text===name&&!b.isTypeOnly)candidates.push(async()=>{const p=await target(path,(s.moduleSpecifier as ts.StringLiteral).text);return p?value(p,b.propertyName?.text??b.name.text,true,seen):null;});
   if(exported&&ts.isExportDeclaration(s)&&!s.isTypeOnly){if(s.exportClause&&ts.isNamedExports(s.exportClause))for(const b of s.exportClause.elements)if(b.name.text===name&&!b.isTypeOnly)candidates.push(async()=>{const p=s.moduleSpecifier&&ts.isStringLiteralLike(s.moduleSpecifier)?await target(path,s.moduleSpecifier.text):path;return p?value(p,b.propertyName?.text??b.name.text,!!s.moduleSpecifier,seen):null;}); }
  }
  if(exported&&candidates.length===0)for(const s of sf.statements)if(ts.isExportDeclaration(s)&&!s.isTypeOnly&&!s.exportClause&&s.moduleSpecifier&&ts.isStringLiteralLike(s.moduleSpecifier)){
   const p=await target(path,s.moduleSpecifier.text);if(!p)return null;const has=await exportsName(p,name,new Set());if(has===null)return null;if(has)candidates.push(()=>value(p,name,true,seen));
  }
  if(candidates.length!==1)return null;return candidates[0]!();
 }
 async function expression(path:string,e:ts.Expression,seen:Set<string>):Promise<string|null>{
  while(ts.isAsExpression(e)||ts.isParenthesizedExpression(e)||ts.isSatisfiesExpression(e))e=e.expression;
  if(ts.isStringLiteralLike(e))return e.text;if(ts.isIdentifier(e))return value(path,e.text,false,seen);
  if(ts.isBinaryExpression(e)&&e.operatorToken.kind===ts.SyntaxKind.PlusToken){const a=await expression(path,e.left,seen),b=await expression(path,e.right,seen);return a===null||b===null?null:a+b;}return null;
 }
 return {async resolve(path:string,body:string):Promise<Record<string,string>>{
  if(!/\b(?:get|post|put|patch|delete|head|options|use|all|route|fetch)\s*(?:<[^;{}]*>)?\s*(?:\?\.)?\(\s*(?:[A-Za-z_$]|\[|\/)/u.test(body))return {};
  const sf=ts.createSourceFile(path,body,ts.ScriptTarget.Latest,true),out:Record<string,string>=Object.create(null),requested=new Set<string>();
  const collect=(n:ts.Node):void=>{if(ts.isCallExpression(n)&&(ts.isIdentifier(n.expression)&&n.expression.text==='fetch'||ts.isPropertyAccessExpression(n.expression)&&['get','post','put','patch','delete','head','options','use','all','route'].includes(n.expression.name.text))){const arg=n.arguments[0];if(arg&&ts.isIdentifier(arg))requested.add(arg.text);else if(arg&&ts.isArrayLiteralExpression(arg))for(const e of arg.elements)if(ts.isIdentifier(e))requested.add(e.text);}ts.forEachChild(n,collect);};collect(sf);
  if(!requested.size)return out;
  for(const s of sf.statements)if(ts.isImportDeclaration(s)&&s.importClause?.namedBindings&&ts.isNamedImports(s.importClause.namedBindings))for(const b of s.importClause.namedBindings.elements){if(!requested.has(b.name.text))continue;const v=await value(path,b.name.text,false,new Set());if(v!==null)out[b.name.text]=v;}
  return out;
 }};
}
