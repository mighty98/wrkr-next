import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {createHash} from 'node:crypto';

const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const versionPattern=/^3\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?$/;
const order=(a,b)=>{const x=a.split('.').map(Number),y=b.split('.').map(Number);for(let i=0;i<3;i++){const d=(y[i]??0)-(x[i]??0);if(d)return d;}return a.localeCompare(b);};
const relative=value=>typeof value==='string'&&!value.startsWith('/')&&!value.includes('\\')&&!value.includes('\0')&&!value.split('/').some(part=>!part||part==='.'||part==='..');
const unquote=value=>value.trim().replace(/^(['"])(.*)\1$/,'$2');

/** Read immutable declarations only. Availability is an operator inventory, never
 * a permission to silently change the repository's requested Python version.
 * A CI matrix describes separate compatibility profiles, not fallback order. */
export function derivePythonRuntimePolicy({repository,revision,projectDirectory='',dockerfilePath,availableVersions=[]}={}) {
  if(typeof repository!=='string'||!path.isAbsolute(repository)||!/^[a-f0-9]{40,64}$/.test(revision??'')||projectDirectory!==''&&!relative(projectDirectory)||dockerfilePath!==undefined&&!relative(dockerfilePath)||!Array.isArray(availableVersions)||availableVersions.some(value=>!versionPattern.test(value)))throw new Error('Python runtime policy requires a pinned repository and bounded runtime inventory');
  const files=execFileSync('git',['-C',repository,'ls-tree','-r','--name-only',revision],{encoding:'utf8',maxBuffer:8*1024*1024}).split('\n');
  const prefix=projectDirectory?projectDirectory+'/':'';
  const evidence=[],exact=[],matrix=[],constraints=[],unresolved=[];
  const read=file=>{if(!files.includes(file))return null;const text=execFileSync('git',['-C',repository,'show',`${revision}:${file}`],{encoding:'utf8',maxBuffer:1024*1024});return {path:file,digest:sha(text),text};};
  const add=(source,kind,value,detail)=>{const item={path:source.path,digest:source.digest,kind,value,...(detail?{detail}:{})};evidence.push(item);return item;};
  for(const filename of ['.python-version','runtime.txt']) {
    const source=read(prefix+filename);if(!source)continue;
    const values=source.text.split(/\r?\n/).map(line=>line.replace(/\s*#.*$/,'').trim()).filter(Boolean).map(value=>filename==='runtime.txt'?value.replace(/^python-/,''):value);
    if(values.length!==1||!versionPattern.test(values[0])){unresolved.push(add(source,'unsupported-exact-runtime',values.join('\n')));continue;}
    exact.push(add(source,'exact-runtime',values[0]));
  }
  if(dockerfilePath){const source=read(dockerfilePath);if(!source)throw new Error('Selected Dockerfile is not committed');for(const match of source.text.matchAll(/^\s*FROM\s+(?:--platform=\S+\s+)?(?:docker\.io\/library\/)?python:([^\s@]+)(?:@sha256:[a-f0-9]{64})?(?:\s+AS\s+\S+)?\s*$/gim)){const version=/^(3\.\d+(?:\.\d+)?)(?:-|$)/.exec(match[1])?.[1];if(version&&versionPattern.test(version))exact.push(add(source,'selected-docker-runtime',version));else unresolved.push(add(source,'unsupported-docker-runtime',match[1]));}}
  const project=read(prefix+'pyproject.toml');
  if(project){const section=/^\[project\]\s*\n([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(project.text)?.[1];const field=section&&/^\s*requires-python\s*=\s*(['"])([^'"\n]+)\1\s*(?:#.*)?$/m.exec(section);if(field)constraints.push(add(project,'requires-python',field[2]));else if(section&&/^\s*requires-python\s*=/m.test(section))unresolved.push(add(project,'unsupported-python-constraint','dynamic or multiline project.requires-python'));}
  const setup=read(prefix+'setup.py');
  if(setup){const field=/\bpython_requires\s*=\s*(['"])([^'"\n]+)\1\s*[,)]/m.exec(setup.text);if(field)constraints.push(add(setup,'requires-python',field[2]));else if(/\bpython_requires\s*=/.test(setup.text))unresolved.push(add(setup,'unsupported-python-constraint','nonliteral setup.py python_requires'));}
  // Root workflow declarations cannot safely be attributed to an arbitrary
  // nested project; callers must use its exact runtime/build declaration.
  if(!projectDirectory)for(const file of files.filter(file=>/^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)).sort()) {
    const source=read(file);if(!source)continue;
    const lines=source.text.split(/\r?\n/);let inJobs=false,current=null;const jobs=[];
    for(const line of lines){if(/^jobs:\s*(?:#.*)?$/.test(line)){inJobs=true;continue;}if(!inJobs)continue;if(/^\S/.test(line)&&line.trim()&&!line.startsWith('#')){inJobs=false;continue;}const job=/^  ([\w-]+):\s*(?:#.*)?$/.exec(line);if(job){current={name:job[1],lines:[]};jobs.push(current);}else current?.lines.push(line);}
    for(const job of jobs){const body=job.lines.join('\n');if(!/uses:\s*actions\/setup-python@/.test(body))continue;
      for(const field of body.matchAll(/^\s+python-version:\s*\[([^\]\n]+)\]\s*(?:#.*)?$/gm)){
        if(!/python-version:\s*['"]?\$\{\{\s*matrix\.python-version\s*\}\}/.test(body))continue;
        const values=field[1].split(',').map(unquote);if(values.length>64||values.some(value=>!versionPattern.test(value))){unresolved.push(add(source,'unsupported-ci-matrix',field[1],job.name));continue;}
        for(const value of values)matrix.push(add(source,'ci-runtime-profile',value,job.name));
      }
      const stepBlocks=body.split(/^\s+-\s+/m).filter(block=>/uses:\s*actions\/setup-python@/.test(block));
      for(const step of stepBlocks){const field=/^\s+python-version:\s*([^\n]+)$/m.exec(step)?.[1];if(!field)continue;if(field.includes('${{')){if(!/^['"]?\$\{\{\s*matrix\.python-version\s*\}\}['"]?$/.test(field.trim())||!matrix.some(item=>item.path===source.path&&item.detail===job.name))unresolved.push(add(source,'unsupported-ci-runtime',field,job.name));continue;}const value=unquote(field.replace(/\s+#.*$/,''));if(versionPattern.test(value))matrix.push(add(source,'ci-runtime-profile',value,job.name));else if(!value.startsWith('['))unresolved.push(add(source,'unsupported-ci-runtime',value,job.name));}
    }
  }
  const parsed=constraints.map(item=>({item,predicate:constraintPredicate(item.value)}));for(const {item,predicate} of parsed)if(!predicate)unresolved.push({...item,kind:'unsupported-python-constraint'});
  const exactVersions=[...new Set(exact.map(item=>item.value))].sort(order),matrixVersions=[...new Set(matrix.map(item=>item.value))].sort(order);
  const conflict=exactVersions.some(a=>exactVersions.some(b=>!compatibleVersion(a,b)));
  const declared=exactVersions.length?exactVersions:matrixVersions;
  for(const version of declared)if(parsed.some(({predicate})=>predicate?.(version)===null))unresolved.push({kind:'runtime-patch-validation-required',value:version,detail:'A minor-version image tag does not prove a patch-sensitive Python constraint.'});
  const permitted=declared.filter(version=>parsed.every(({predicate})=>predicate?.(version)===true));
  const inventory=[...new Set(availableVersions)].sort(order);
  const profiles=declared.map(version=>({version,allowedByConstraints:permitted.includes(version),availableVersions:inventory.filter(available=>version===available||version.split('.').length===2&&available.startsWith(version+'.')),...(matrixVersions.includes(version)?{ciDeclared:true}:{})}));
  const blockingUnresolved=unresolved.filter(item=>!exactVersions.length||!item.kind.startsWith('unsupported-ci-'));
  const selectedVersion=!conflict&&!blockingUnresolved.length?permitted[0]??null:null;
  const result={kind:'PythonRuntimeDeclarationPolicy',version:1,source:{revision,projectDirectory},selectionPolicy:'exact-declaration-then-highest-declared-ci-profile-no-silent-downgrade',status:conflict?'conflicting-declarations':blockingUnresolved.length?'unresolved-declarations':declared.length&&!permitted.length?'constraint-conflict':declared.length?'declared':'runtime-unspecified',selectedVersion,profiles,evidence,unresolved,blockingUnresolved,availabilityChecked:availableVersions.length>0};
  return Object.freeze({...result,digest:sha(JSON.stringify(result))});
}
/** The worker default is permitted only when source leaves the concrete runtime
 * unspecified and every literal source constraint proves that default valid. */
export function pythonRuntimeFallbackAllowed(policy,version) {
  return policy?.status==='runtime-unspecified'&&versionPattern.test(version)&&!policy.blockingUnresolved?.length&&policy.evidence.filter(item=>item.kind==='requires-python').every(item=>constraintPredicate(item.value)?.(version)===true);
}
function compatibleVersion(a,b){return a===b||a.split('.').length===2&&b.startsWith(a+'.')||b.split('.').length===2&&a.startsWith(b+'.');}
function constraintPredicate(value){const pieces=value.split(',').map(x=>x.trim());if(!pieces.length)return null;const rules=[];for(const piece of pieces){const match=/^(>=|<=|==|!=|>|<|~=)\s*(3\.\d+(?:\.\d+)?)(\.\*)?$/.exec(piece);if(!match||match[3]&&!['==','!='].includes(match[1]))return null;const [,op,target,wildcard]=match;rules.push(version=>{const a=version.split('.').map(Number),b=target.split('.').map(Number);let comparison=0;for(let i=0;i<3;i++)if((a[i]??0)!==(b[i]??0)){comparison=Math.sign((a[i]??0)-(b[i]??0));break;}const prefix=version===target||version.startsWith(target+'.');if(wildcard)return op==='=='?prefix:!prefix;if(a.length===2&&a[0]===b[0]&&a[1]===b[1]){if(op==='>=')return (b[2]??0)===0?true:null;if(op==='<')return (b[2]??0)===0?false:null;if(op==='~=')return (b[2]??0)===0?true:null;return null;}switch(op){case '>=':return comparison>=0;case '<=':return comparison<=0;case '>':return comparison>0;case '<':return comparison<0;case '==':return comparison===0;case '!=':return comparison!==0;case '~=':return comparison>=0&&(b.length===2?a[0]===b[0]:a[0]===b[0]&&a[1]===b[1]);default:return false;}});}return version=>{const results=rules.map(rule=>rule(version));return results.includes(false)?false:results.includes(null)?null:true;};}
