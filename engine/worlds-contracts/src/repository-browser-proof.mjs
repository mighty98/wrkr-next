import {admitOwnedBrowserSimulation} from './browser-simulation.mjs';
import {validateBoundaryInventory} from './boundary-inventory.mjs';
import {admitNetworkWorldPlan} from './network-world.mjs';
export const repositoryBrowserOwnedOrigin='http://worlds-browser.local';
const roles=new Set(['button','checkbox','combobox','dialog','gridcell','heading','link','listbox','menuitem','option','radio','row','status','switch','tab','textbox','treeitem']);
const keys=new Set(['Tab','Shift+Tab','Enter','Space','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown']);
const object=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const fields=(value,names)=>object(value)&&Object.keys(value).sort().join(',')===[...names].sort().join(',');
const text=value=>typeof value==='string'&&value.length>0&&value.length<=4096&&!value.includes('\0');
const path=value=>typeof value==='string'&&value.length<=2048&&value.startsWith('/')&&!value.startsWith('//')&&!/[?#\\]/u.test(value)&&!value.split('/').includes('..');
export const repositoryBrowserActions=Object.freeze(['fill','press','click','double-click','hover','drag','check','uncheck','select','navigate','back','forward','reload','scroll','clear-session','restore-session','observe','upload','download','open-window','identify-window','switch-window','close-window']);
export function validRepositoryBrowserExpectation(value){
 return fields(value,['kind','text'])&&value.kind==='text-visible'&&text(value.text)
  ||fields(value,['kind','role','name'])&&value.kind==='role-visible'&&roles.has(value.role)&&text(value.name)
  ||fields(value,['kind','path'])&&value.kind==='url-path'&&path(value.path);
}
const fileName=value=>typeof value==='string'&&value.length>0&&value.length<=180&&!/[\\/\u0000-\u001f]/u.test(value)&&value!=='.'&&value!=='..';
const windowName=value=>typeof value==='string'&&/^[a-z][a-z0-9-]{0,31}$/u.test(value);
/** Reviewed literal form values preserve bytes, including clearing and spaces.
 * This retains the authoring boundary's existing sensitive-literal refusal;
 * imported credential state belongs to a separate private authority. */
export function validBrowserSyntheticValue(value){return typeof value==='string'&&value.length<=1000&&!value.includes('\0')&&!/\b(?:bearer|password|secret|token|sk-)/iu.test(value);}
function action(value,origin){
 if(!object(value)||!repositoryBrowserActions.includes(value.action))return false;
 const exact=names=>fields(value,['action',...names]);
 switch(value.action){
 case 'fill':case 'select':return exact(['label','value'])&&text(value.label)&&validBrowserSyntheticValue(value.value);
 case 'press':return exact(['label','key'])&&(value.label===null||text(value.label))&&keys.has(value.key);
 case 'click':case 'double-click':case 'hover':return exact(['role','name'])&&roles.has(value.role)&&text(value.name);
 case 'drag':return exact(['sourceLabel','targetLabel'])&&text(value.sourceLabel)&&text(value.targetLabel);
 case 'check':case 'uncheck':return exact(['label'])&&text(value.label);
 case 'navigate':return exact(['path'])&&path(value.path);
 case 'scroll':return exact(['region','edge'])&&(value.region===null||text(value.region))&&['start','end'].includes(value.edge);
 case 'upload':return exact(['label','file'])&&text(value.label)&&fields(value.file,['name','mimeType','contentBase64'])&&fileName(value.file.name)&&typeof value.file.mimeType==='string'&&value.file.mimeType.length<=120&&/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu.test(value.file.mimeType)&&typeof value.file.contentBase64==='string'&&value.file.contentBase64.length<=128*1024&&/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value.file.contentBase64);
 case 'download':return exact(['role','name','expectedName','maximumBytes'])&&['button','link'].includes(value.role)&&text(value.name)&&(value.expectedName===null||fileName(value.expectedName))&&Number.isSafeInteger(value.maximumBytes)&&value.maximumBytes>0&&value.maximumBytes<=100*1024*1024;
 case 'open-window':return exact(['name','role','control'])&&windowName(value.name)&&value.name!=='product'&&['button','link'].includes(value.role)&&text(value.control);
 case 'identify-window':return exact(['name','origin'])&&windowName(value.name)&&value.name!=='product'&&value.origin===origin;
 case 'switch-window':case 'close-window':return exact(['name'])&&windowName(value.name);
 case 'restore-session':return exact([]);
 case 'observe':return exact(['name','expectation'])&&text(value.name)&&validRepositoryBrowserExpectation(value.expectation);
 default:return exact([]);
 }
}
/** The accepted input is preserved in its entirety. Unsupported actor, external
 * origin and simulation contracts are never silently ignored. */
export function repositoryBrowserOrigin(value){
 if(value?.actorProfile==null)return repositoryBrowserOwnedOrigin;
 const env=value.environment,profile=value.actorProfile;
 if(!fields(profile,['actorId','stateDigest'])||typeof profile.actorId!=='string'||!profile.actorId||profile.actorId.length>128||!(/^[a-f0-9]{64}$/u.test(profile.stateDigest??''))||!fields(env,['environmentId','environmentVersion','baseUrl','revision'])||typeof env.environmentId!=='string'||!env.environmentId||!Number.isSafeInteger(env.environmentVersion)||env.environmentVersion<1||env.revision!==value.revision)throw Error('Browser actor requires its exact reviewed source-owned environment');
 try{const url=new URL(env.baseUrl);if(url.origin!==env.baseUrl||!['http:','https:'].includes(url.protocol))throw Error();}catch{throw Error('Browser actor origin is invalid');}
 return env.baseUrl;
}
export function validateRepositoryBrowserInput(value){
 const origin=repositoryBrowserOrigin(value);
 const allowed=['scenarioId','revision','route','actions','expectation','sourcePath','actorProfile','environment','originPolicy','pathCoverage','explorer','simulation','networkWorld'];
 if(!object(value)||Object.keys(value).some(key=>!allowed.includes(key))||typeof value.scenarioId!=='string'||!value.scenarioId||value.scenarioId.length>256||!/^[a-f0-9]{40,64}$/u.test(value.revision??'')
  ||!path(value.route)||typeof value.sourcePath!=='string'||!value.sourcePath||value.sourcePath.length>1024||value.sourcePath.startsWith('/')||/[\\\0]/u.test(value.sourcePath)||value.sourcePath.split('/').some(part=>!part||part==='.'||part==='..')
  ||!Array.isArray(value.actions)||value.actions.length>24||!value.actions.every(item=>action(item,origin))||!validRepositoryBrowserExpectation(value.expectation))throw Error('Owned repository browser input requires bounded supported actions and source-relative identity');
 for(const feature of ['originPolicy','explorer'])if(value[feature]!=null)throw Error(`Owned repository browser proof does not yet support ${feature}; its reviewed contract cannot be dropped`);
 if(value.environment!=null&&value.actorProfile==null)throw Error('Owned repository browser proof requires a source-owned environment; remote environment bindings need an explicit owned lease contract');
 if(value.pathCoverage!=null){const p=value.pathCoverage;
  if(!fields(p,['schemaVersion','requirements'])||p.schemaVersion!==1||!Array.isArray(p.requirements)||p.requirements.length>64||p.requirements.some(item=>!fields(item,['id','kind','label','actionIndex','transition'])||!text(item.id)||!text(item.label)||!['action','checkpoint'].includes(item.kind)||!Number.isSafeInteger(item.actionIndex)||item.actionIndex<0||item.actionIndex>=value.actions.length||item.transition!==null||item.kind==='checkpoint'&&value.actions[item.actionIndex].action!=='observe'))throw Error('Owned repository browser path requires supported exact action and checkpoint coverage');
 }
 if(value.actorProfile==null&&value.actions.some(item=>item.action==='restore-session'))throw Error('Session restoration requires reviewed actor state');
 if(value.networkWorld!==undefined){const world=value.networkWorld;if(!object(world)||Object.keys(world).some(key=>!['inventory','plan','stateMachines'].includes(key))||JSON.stringify(world).length>4*1024*1024)throw Error('Invalid browser network world');const inventory=validateBoundaryInventory(world.inventory);if(inventory.source.revision!==value.revision)throw Error('Browser network world revision differs');admitNetworkWorldPlan(world.plan,inventory);}
 if(value.simulation!=null)admitOwnedBrowserSimulation(value.simulation,origin);
 const windows=new Map([['product',true]]);let active='product';
 for(const action of value.actions){
  if(action.action==='open-window'){if(windows.has(action.name)||windows.size>=5)throw Error('Reviewed window ownership exceeded');windows.set(action.name,false);}
  if(action.action==='identify-window'){if(action.name==='product'||!windows.has(action.name))throw Error('Reviewed window does not exist');windows.set(action.name,true);}
  if(action.action==='switch-window'){if(windows.get(action.name)!==true)throw Error('Reviewed window is not identified');active=action.name;}
  if(action.action==='close-window'){if(action.name==='product'||action.name===active||!windows.delete(action.name))throw Error('Reviewed window cannot be closed');}
 }
 return value;
}
export function repositoryBrowserObservationMatches(observation,origin){
 if(!observation||!validRepositoryBrowserExpectation(observation.expectation)||observation.origin!==origin)return false;
 if(observation.expectation.kind==='url-path')return observation.locator===null&&observation.path===observation.expectation.path;
 return observation.locator?.count===1&&observation.locator.visibleCount===1;
}
