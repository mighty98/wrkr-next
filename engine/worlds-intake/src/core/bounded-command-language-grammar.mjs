import {createHash} from 'node:crypto';

const sha=value=>`sha256:${createHash('sha256').update(value).digest('hex')}`;
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
function refusal(code,message,source){return Object.freeze({kind:'WorldsBoundedCommandLanguageGrammarRefusal',version:1,status:'refused',code,message,source});}
function exact(value,keys,label){if(!plain(value)||Object.keys(value).length!==keys.length||keys.some(key=>!Object.hasOwn(value,key)))throw Error(`${label} is incomplete or has unknown fields`);}
function identifier(value,label){if(typeof value!=='string'||!/^[A-Za-z_$][\w$]*$/.test(value))throw Error(`${label} must be an identifier`);return value;}
function sourceCoordinate(value){exact(value,['path','bytes','digest'],'source');if(typeof value.path!=='string'||!value.path||value.path.startsWith('/')||value.path.split('/').some(part=>!part||part==='.'||part==='..')||typeof value.bytes!=='string'||!/^sha256:[a-f0-9]{64}$/.test(value.digest)||sha(value.bytes)!==value.digest)throw Error('Source bytes do not match their declared coordinate');return value;}
function body(source,name){const start=new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`,'g').exec(source);if(!start)return null;let depth=1,index=start.index+start[0].length,quote=null,escape=false;for(;index<source.length;index+=1){const char=source[index];if(quote){if(escape)escape=false;else if(char==='\\')escape=true;else if(char===quote)quote=null;continue;}if(char==='"'||char==="'"||char==='`'){quote=char;continue;}if(char==='{')depth+=1;else if(char==='}'&&--depth===0)return {text:source.slice(start.index,index+1),start:start.index,end:index+1};}return null;}
function range(source,start,end){return {startLine:source.slice(0,start).split('\n').length,endLine:source.slice(0,end).split('\n').length};}
function declaredStrings(source,name){const expression=new RegExp(`\\b(?:const|let)\\s+${name}\\s*=\\s*(?:Object\\.freeze\\s*\\(\\s*)?\\[([^\\]]*)\\]\\s*\\)?\\s*;`,'m').exec(source);if(!expression)return null;const values=[...expression[1].matchAll(/(['"])([A-Za-z0-9:_-]{1,128})\1/g)].map(match=>match[2]);if(!values.length||new Set(values).size!==values.length||values.join(',').replace(/[^,]/g,'')!==expression[1].replace(/(['"][A-Za-z0-9:_-]{1,128}['"]|\s)/g,'').replace(/[^,]/g,''))return null;return {values:[...values].sort(),start:expression.index,end:expression.index+expression[0].length};}

/**
 * Extracts one deliberately narrow command grammar.  It admits only a literal
 * finite allowlist guarded by the parser, with a dispatcher that has exactly
 * one return path to that parser.  General dynamic command languages receive a
 * frontier rather than a guessed finite route set.
 */
export function extractBoundedCommandLanguageGrammar({source,declaration}={}){
  const coordinate=sourceCoordinate(source);exact(declaration,['allowlistIdentifier','parserFunction','dispatcherFunction'],'grammar declaration');const allowlist=identifier(declaration.allowlistIdentifier,'allowlist identifier'),parserName=identifier(declaration.parserFunction,'parser function'),dispatcherName=identifier(declaration.dispatcherFunction,'dispatcher function');const parser=body(source.bytes,parserName),dispatcher=body(source.bytes,dispatcherName),declared=declaredStrings(source.bytes,allowlist);
  if(!declared)return refusal('DYNAMIC_COMMAND_LANGUAGE_FRONTIER','No finite literal command allowlist is declared at the requested source coordinate; grammar enumeration would be invented.',{path:coordinate.path,digest:coordinate.digest});
  if(!parser||!dispatcher)return refusal('COMMAND_GRAMMAR_DISPATCHER_UNRESOLVED','The declared parser or dispatcher function cannot be isolated as one complete source function.',{path:coordinate.path,digest:coordinate.digest});
  const guard=new RegExp(`\\b${allowlist}\\.includes\\s*\\(`), rejected=/\bthrow\b/.test(parser.text), parserReturns=/\breturn\b/.test(parser.text);
  const parserCall=new RegExp(`\\b${parserName}\\s*\\(`,'g'), calls=[...dispatcher.text.matchAll(parserCall)].length, returns=[...dispatcher.text.matchAll(/\breturn\b/g)].length;
  if(!guard.test(parser.text)||!rejected||!parserReturns||calls!==1||returns!==1)return refusal('COMMAND_GRAMMAR_EXHAUSTIVENESS_UNPROVEN','The source does not prove one allowlist guard and one dispatcher return path through the parser; no finite command grammar is admitted.',{path:coordinate.path,digest:coordinate.digest});
  return Object.freeze({kind:'WorldsBoundedCommandLanguageGrammar',version:1,status:'admitted',source:{path:coordinate.path,digest:coordinate.digest,ranges:[{...range(source.bytes,declared.start,declared.end),role:'literal-command-allowlist'},{...range(source.bytes,parser.start,parser.end),role:'guarded-parser'},{...range(source.bytes,dispatcher.start,dispatcher.end),role:'single-path-dispatcher'}]},grammar:{kind:'literal-command-allowlist-v1',commands:declared.values},proof:{parser:parserName,dispatcher:dispatcherName,allowlist,guard:'includes-and-throw',dispatcherReturns:1,dispatcherParserCalls:1}});
}
