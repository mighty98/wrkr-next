import {spawn} from 'node:child_process';
import {hostChildEnv,hostPython} from '../host-platform.js';
import {createHash} from 'node:crypto';
const hash=(value:string|Buffer)=>'sha256:'+createHash('sha256').update(value).digest('hex');
const parser=String.raw`
import ast,sys,json,hashlib
if sys.implementation.name!='cpython' or sys.version_info[:2] not in ((3,9),(3,10),(3,11),(3,12),(3,13),(3,14)): raise RuntimeError('unsupported parser')
b=sys.stdin.buffer.read(1048577)
if len(b)>1048576: raise RuntimeError('source budget')
t=ast.parse(b,filename='<pinned-source>',mode='exec')
lines=b.splitlines(keepends=True); offsets=[0]
for line in lines: offsets.append(offsets[-1]+len(line))
def location(n):
 s=[n.lineno,n.col_offset,n.end_lineno,n.end_col_offset]
 a=offsets[s[0]-1]+s[1]; z=offsets[s[2]-1]+s[3]
 return {'span':s,'startOffset':a,'endOffset':z,'digest':'sha256:'+hashlib.sha256(b[a:z]).hexdigest()}
rows=[]; count=0
for n in ast.walk(t):
 count+=1
 if count>50000: raise RuntimeError('AST budget')
 if isinstance(n,ast.DictComp) and isinstance(n.value,ast.Call) and isinstance(n.value.func,ast.Name) and n.value.func.id=='getattr' and len(n.value.args) in (2,3) and not n.value.keywords and not any(isinstance(x,ast.Starred) for x in n.value.args):
  if len(rows)>=256: raise RuntimeError('expression budget')
  rows.append({'call':location(n.value),'consumer':location(n)})
print(json.dumps({'parser':{'implementation':'cpython','version':list(sys.version_info[:3])},'pairs':rows},separators=(',',':')))
`;
type Location={span:[number,number,number,number];startOffset:number;endOffset:number;digest:string};
export interface PythonSourceExpressionOverlay {kind:'PythonSourceExpressionOverlay';version:1;path:string;sourceDigest:string;parserDigest:string;parser:{implementation:'cpython';version:number[]};pairs:Array<{call:Location;consumer:Location}>;semantics:'syntax-only'}
const admitted=new WeakMap<object,PythonSourceExpressionOverlay>();
/** The analysis-host parser version is recorded independently of the selected
 * customer runtime. This proves syntax identities, never target-runtime semantics.
 * Parses bytes, never imports or executes customer source. Missing interpreter,
 * unsupported syntax and every budget violation are explicit refusal. */
export async function parsePythonSourceExpressions(path:string,bytes:Buffer):Promise<PythonSourceExpressionOverlay>{
 if(bytes.length>1048576||!path||path.startsWith('/')||path.includes('\\')||path.includes('\0')||path.split('/').some(p=>!p||p==='.'||p==='..'))throw Error('Python source overlay input');
 const python=await hostPython();if(!python)throw Error('Python parser unavailable, unsupported source or budget');
 const output=await new Promise<string>((resolve,reject)=>{const p=spawn(python.command,[...python.args,'-I','-S','-c',parser],{stdio:['pipe','pipe','pipe'],env:hostChildEnv(),windowsHide:true});let stdout='',size=0,settled=false;const finish=(error?:Error)=>{if(settled)return;settled=true;clearTimeout(timer);if(error){p.kill('SIGKILL');reject(error);}else resolve(stdout);};const timer=setTimeout(()=>finish(Error('Python parser deadline')),5000);p.on('error',e=>finish(e));p.stdout.on('data',(b:Buffer)=>{size+=b.length;if(size>262144)finish(Error('Python parser output budget'));else stdout+=b.toString('utf8');});p.stderr.on('data',()=>{});p.on('close',code=>finish(code===0?undefined:Error('Python parser unavailable, unsupported source or budget')));p.stdin.on('error',()=>{});p.stdin.end(bytes);});
 const value=JSON.parse(output) as Pick<PythonSourceExpressionOverlay,'parser'|'pairs'>;
 for(const pair of value.pairs)for(const loc of [pair.call,pair.consumer])if(loc.startOffset<0||loc.endOffset<=loc.startOffset||loc.endOffset>bytes.length||hash(bytes.subarray(loc.startOffset,loc.endOffset))!==loc.digest)throw Error('Python parser source slice mismatch');
 const result:PythonSourceExpressionOverlay={kind:'PythonSourceExpressionOverlay',version:1,path,sourceDigest:hash(bytes),parserDigest:hash(parser),...value,semantics:'syntax-only'};admitted.set(result,structuredClone(result));return result;
}
export function requirePythonSourceExpressionOverlay(value:PythonSourceExpressionOverlay):PythonSourceExpressionOverlay{const saved=admitted.get(value);if(!saved||JSON.stringify(saved)!==JSON.stringify(value))throw Error('Python source expression overlay is not independently parsed');return structuredClone(saved);}
