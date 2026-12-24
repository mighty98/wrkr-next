import path from 'node:path';
import {readFileSync} from 'node:fs';
import {admitOwnerContainerDelivery} from '@thewrkr/worlds-contracts/owner-container-delivery';
const resultFlowObserver=readFileSync(new URL('../python/python-attribute-result-flow.py',import.meta.url),'utf8');
const attributeObserver = readFileSync(new URL('../python/python-attribute-resolution.py', import.meta.url), 'utf8');
const registryObserver = readFileSync(new URL('../python/python-registry-observation.py', import.meta.url), 'utf8');

const relative=value=>typeof value==='string'&&value.length>0&&value.length<=1024&&!path.posix.isAbsolute(value)&&!value.includes('\\')&&!value.includes('\0')&&!value.split('/').some(part=>part==='..'||part==='.'||!part);

/**
 * A reviewed CLI case runs a committed entry file of any language inside an
 * admitted process world. Its inputs are the world plan; there is no generated
 * program, shell text or caller-chosen image.
 */
export function validateRepositoryScriptInput(input) {
  if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('Invalid reviewed repository script');
  if(Object.keys(input).some(key=>!['scriptPath','runtimeId','world','ownerDelivery','batch','moduleTier','attributeResolution','attributeResultFlow','registryResolution','terminal'].includes(key))||!relative(input.scriptPath)||!input.world||typeof input.world!=='object'||Array.isArray(input.world))throw new Error('Invalid reviewed repository script');
  if(input.ownerDelivery!==undefined){
    if(!/(?:^|\/)Dockerfile(?:\.[A-Za-z0-9_.-]+)?$/u.test(input.scriptPath)||input.runtimeId!==`container:${input.scriptPath}`||input.batch!==undefined||input.moduleTier!==undefined)throw new Error('Owner delivery requires one exact Dockerfile target without generated or source-read controls.');
    admitOwnerContainerDelivery(input.ownerDelivery);
  }
  if(input.moduleTier!==undefined&&(!input.moduleTier||typeof input.moduleTier!=='object'||Array.isArray(input.moduleTier)))throw new Error('Invalid reviewed repository script module tier');
  if(input.runtimeId!==undefined&&(typeof input.runtimeId!=='string'||!input.runtimeId||input.runtimeId.length>1024))throw new Error('Invalid reviewed repository script runtime');
  const python=input.scriptPath.endsWith('.py');
  for(const key of ['attributeResolution','attributeResultFlow','registryResolution'])if(input[key]!==undefined&&(input[key]!==true||!python))throw new Error(`Python observation ${key} applies only to a Python entry`);
  if(input.attributeResultFlow&&input.attributeResolution)throw Error('Invalid attribute result flow mode');
  if(input.terminal!==undefined&&input.batch!==undefined)throw Error('Terminal interaction cannot be combined with generated process inputs');
  if(input.terminal!==undefined&&(input.attributeResolution||input.attributeResultFlow||input.registryResolution))throw Error('Terminal transcript cannot carry Python source-observer records');
}

/**
 * A reviewed repository command run in a process world: its argv starts a
 * committed entry file, whose boundaries the world is discovered from. The
 * world plan supplies its env and files; the command takes no literal ones.
 */
export function validateRepositoryCommandWorldInput(input) {
  if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('Invalid reviewed repository command');
  if(Object.keys(input).some(key=>!['argv','entryPath','runtimeId','cwd','world','batch','terminal'].includes(key)))throw new Error('A repository command in a process world takes argv, its entry, an optional runtime and working directory, and the world; env and files come from the world plan');
  if(!relative(input.entryPath))throw new Error('A repository command in a process world names the committed entry file its argv runs');
  if(!Array.isArray(input.argv)||!input.argv.length||input.argv.length>64||input.argv.some(value=>typeof value!=='string'||!value||value.includes('\0')||value.length>4096))throw new Error('Invalid reviewed repository command argv');
  if(input.cwd!==undefined&&!relative(input.cwd))throw new Error('Invalid reviewed repository command working directory');
  if(input.runtimeId!==undefined&&(typeof input.runtimeId!=='string'||!input.runtimeId||input.runtimeId.length>1024))throw new Error('Invalid reviewed repository command runtime');
  if(!input.world||typeof input.world!=='object'||Array.isArray(input.world))throw new Error('Invalid reviewed repository command world');
  if(input.terminal!==undefined&&input.batch!==undefined)throw Error('Terminal interaction cannot be combined with generated process inputs');
}

/**
 * Python entry launcher: verifies the materialized entry against the pinned
 * digest, then runs it as a script or, for __main__.py, as its package module.
 * The process world supplies argv, env, stdin and files; this only starts code.
 */
export function buildPythonProcessInvocation({scriptPath,digest,argv,attributeResolution=false,attributeResultFlow=false,registryResolution=false,terminal=false}) {
  if(terminal&&(attributeResolution||attributeResultFlow||registryResolution))throw Error('Terminal transcript cannot carry Python source-observer records');
  const program=`import hashlib,os,runpy,sys,json,importlib.util\nplan=json.loads(sys.argv[1]); p=os.path.realpath(plan['scriptPath']); root=os.getcwd()\nif plan['attributeResolution'] or plan['attributeResultFlow'] or plan['registryResolution']:\n exec(sys.argv[2],globals())\nif plan['attributeResolution']: install_attribute_observer(root,plan['digest'])\nif plan['attributeResultFlow']: install_attribute_result_flow(root,plan['digest'])\nif plan['registryResolution']: install_registry_observer(root,plan['digest'])\nif os.path.commonpath([root,p])!=root or hashlib.sha256(open(p,'rb').read()).hexdigest()!=plan['digest']: raise RuntimeError('Materialized script differs from pinned source')\nsys.argv=[p]+plan['arguments']\nif os.path.basename(p)=='__main__.py':\n package_root=os.path.dirname(p)\n while os.path.isfile(os.path.join(package_root,'__init__.py')): package_root=os.path.dirname(package_root)\n module=os.path.relpath(p,package_root)[:-3].replace(os.sep,'.')\n if any(not part.isidentifier() for part in module.split('.')): raise RuntimeError('Invalid source module path')\n sys.path.insert(0,package_root); spec=importlib.util.find_spec(module)\n if not spec or os.path.realpath(spec.origin)!=p: raise RuntimeError('Repository module resolved outside pinned entry')\n if not plan['terminal']: print('WORLDS_SCRIPT_READY='+plan['digest'],flush=True)\n runpy.run_module(module,run_name='__main__',alter_sys=True)\nelse:\n sys.path.insert(0,os.path.dirname(p))\n if not plan['terminal']: print('WORLDS_SCRIPT_READY='+plan['digest'],flush=True)\n runpy.run_path(p,run_name='__main__')`;
  const observer=[...(attributeResolution?[attributeObserver]:[]),...(attributeResultFlow?[resultFlowObserver]:[]),...(registryResolution?[registryObserver]:[])].join('\n');
  return ['python3','-c',program,JSON.stringify({scriptPath,digest,arguments:argv,attributeResolution,attributeResultFlow,registryResolution,terminal}),...(observer?[observer]:[])];
}
