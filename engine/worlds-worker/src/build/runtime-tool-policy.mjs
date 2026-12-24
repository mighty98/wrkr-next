import {parse} from 'smol-toml';
import {execFileSync} from 'node:child_process';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {PYTHON_TOOL} from '@thewrkr/worlds-worker/build/runtime-tool-artifact';
const relative=value=>typeof value==='string'&&value.length<4096&&!/[\\\x00-\x1f]/.test(value)&&value.split('/').every(p=>p&&p!=='.'&&p!=='..');
/** Explicit fixture/source declaration is evidence for capability selection,
 * never an arbitrary URL, image, binary, host path, or verifier callback. */
export function admitRuntimeTools({requests,source,files=[]}){
 if(!Array.isArray(requests)||requests.length!==1)throw Error('Runtime tools currently require exactly one Python capability');
 const request=requests[0],e=request?.evidence;
 if(!request||Object.keys(request).some(k=>!['runtime','constraint','evidence'].includes(k))||request.runtime!=='python'||typeof request.constraint!=='string'||request.constraint.length>256||!e||Object.keys(e).some(k=>!['kind','path','digest'].includes(k))||!['input-file','source-file'].includes(e.kind)||!relative(e.path)||!e.path.endsWith('pyproject.toml'))throw Error('Invalid runtime tool declaration evidence');
 const content=e.kind==='input-file'?files.find(file=>file.path===e.path)?.content:execFileSync('git',['-C',source.repository,'show',`${source.revision}:${e.path}`],{encoding:'utf8',maxBuffer:1024*1024});
 if(typeof content!=='string'||digest(content)!==e.digest||parse(content).project?.['requires-python']!==request.constraint)throw Error('Runtime tool constraint differs from source/input bytes');
 const actual=PYTHON_TOOL.version.split('.').map(Number);
 for(const part of request.constraint.split(',')){
  const m=/^\s*(>=|>|<=|<|==|!=)\s*(\d+)\.(\d+)(?:\.(\d+))?\s*$/.exec(part);if(!m)throw Error('Runtime tool constraint syntax is not yet supported');
  const wanted=m.slice(2).map(x=>Number(x??0));let cmp=0;for(let i=0;i<3;i++){if(actual[i]!==wanted[i]){cmp=Math.sign(actual[i]-wanted[i]);break;}}
  if(!({'>=':cmp>=0,'>':cmp>0,'<=':cmp<=0,'<':cmp<0,'==':cmp===0,'!=':cmp!==0}[m[1]]))throw Error('Reviewed runtime tool does not satisfy declared constraint');
 }
 const body={kind:'RuntimeToolRequestAdmission',version:1,runtime:'python',constraint:request.constraint,evidence:{...e,...(e.kind==='source-file'?{revision:source.revision}:{})},providerDigest:digest(PYTHON_TOOL),capabilities:['interpreter-discovery','standard-library'],unknowns:['third-party-extension-compilation','optional-crypt-module']};
 return Object.freeze({...body,digest:digest(body)});
}
