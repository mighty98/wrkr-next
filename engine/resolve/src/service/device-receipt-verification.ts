import {assuranceDigest} from '@thewrkr/worlds';

const sha=/^sha256:[a-f0-9]{64}$/u;
const containerId=/^[a-f0-9]{64}$/u;
const packageName=/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/u;
const accessibleRole=/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,127}$/u;

function reviewedAndroidStep(step:Record<string,unknown>):boolean{
 const selector=step.selector as Record<string,unknown>|undefined;
 if(!selector||typeof selector!=='object'||Array.isArray(selector)
  ||Object.keys(selector).sort().join(',')!=='name,role'
  ||typeof selector.role!=='string'||!accessibleRole.test(selector.role)
  ||typeof selector.name!=='string'||!selector.name||selector.name.length>128||selector.name.includes('\0'))return false;
 const fields=Object.keys(step).sort().join(',');
 if(step.kind==='press')return fields==='kind,selector';
 if(step.kind==='setText')return fields==='kind,selector,text'&&typeof step.text==='string'&&step.text.length<=4096&&!step.text.includes('\0');
 return step.kind==='observe'&&fields==='expected,kind,selector'
  &&typeof step.expected==='string'&&step.expected.length<=4096&&!step.expected.includes('\0');
}

function verifyAndroidDeviceReceipt(receipt:Record<string,unknown>,revision:string):Record<string,unknown>{
 const {digest,...body}=receipt;
 if(receipt.kind!=='WorldsDeviceReceipt'||receipt.version!==1||receipt.revision!==revision
  ||typeof receipt.id!=='string'||!/^[a-f0-9-]{36}$/u.test(receipt.id)
  ||receipt.platform!=='android-emulator-v1'
  ||receipt.observationTrust!=='worlds-sidecar-agent-device-android'
  ||typeof receipt.app!=='string'||!packageName.test(receipt.app)
  ||typeof receipt.serial!=='string'||!/^emulator-[0-9]+$/u.test(receipt.serial)
  ||typeof receipt.containerId!=='string'||!containerId.test(receipt.containerId)
  ||typeof receipt.observerId!=='string'||!containerId.test(receipt.observerId)
  ||receipt.observerId===receipt.containerId
  ||typeof receipt.sourceDigest!=='string'||!sha.test(receipt.sourceDigest)
  ||typeof receipt.artifactDigest!=='string'||!sha.test(receipt.artifactDigest)
  ||typeof receipt.apkDigest!=='string'||!sha.test(receipt.apkDigest)
  ||typeof receipt.emulatorImage!=='string'||!sha.test(receipt.emulatorImage)
  ||typeof receipt.observerImage!=='string'||!sha.test(receipt.observerImage)
  ||typeof receipt.openDigest!=='string'||!sha.test(receipt.openDigest)
  ||!Array.isArray(receipt.plan)||receipt.plan.length<1||receipt.plan.length>32
  ||receipt.planDigest!==assuranceDigest(receipt.plan)
  ||digest!==assuranceDigest(body))throw Error('Android device receipt identity or digest differs.');
 const plan=receipt.plan as Array<Record<string,unknown>>;
 if(plan.at(-1)?.kind!=='observe'||plan.some(step=>!step||typeof step!=='object'||Array.isArray(step)
  ||!reviewedAndroidStep(step)))throw Error('Android device reviewed plan is invalid.');
 const cleanup=receipt.cleanup as Record<string,unknown>|undefined;
 if(cleanup?.status!=='closed'||cleanup.removed!==true||cleanup.observerRemoved!==true
  ||cleanup.emulatorRemoved!==true||cleanup.stageRemoved!==true)
  throw Error('Android emulator, observer or stage removal was not verified.');
 const actions=receipt.actions;
 if(!Array.isArray(actions)||actions.length>plan.length)throw Error('Android device action sequence is invalid.');
 let failed=false,observations=0;
 for(let index=0;index<actions.length;index++){
  const event=actions[index] as Record<string,unknown>;
  const step=plan[index];
  const selected=event?.selected as Record<string,unknown>|undefined;
  if(!event||!step||!selected)throw Error('Android device action is missing a reviewed step or selection.');
  const selector=step.selector as Record<string,unknown>;
  const oracle=event?.oracle as Record<string,unknown>|null|undefined;
  if(event?.sequence!==index+1||event.containerId!==receipt.containerId||event.observerId!==receipt.observerId
   ||!event.action||assuranceDigest(event.action)!==assuranceDigest(step)
   ||selected.kind!==selector.role||selected.label!==selector.name
   ||typeof selected.ref!=='string'||!/^e[1-9][0-9]*$/u.test(selected.ref)
   ||typeof event.beforeDigest!=='string'||!sha.test(event.beforeDigest)
   ||typeof event.afterDigest!=='string'||!sha.test(event.afterDigest))
   throw Error('Android device action does not match its reviewed step and owned observer.');
  if(step.kind==='observe'){
   observations++;
   if(!oracle||oracle.expected!==step.expected||typeof oracle.observed!=='string'
    ||oracle.passed!==(oracle.expected===oracle.observed)
    ||event.operationDigest!==null||event.beforeDigest!==event.afterDigest)
    throw Error('Android observation oracle differs from its recorded accessibility action.');
   if(!oracle.passed)failed=true;
  }else if(oracle!==null||typeof event.operationDigest!=='string'||!sha.test(event.operationDigest))
   throw Error('Android mutation carried an invalid observer operation.');
 }
 const completed=observations>0&&actions.length===plan.length;
 // Worlds also reports incomplete when its final agent-device close fails.
 // That close result is not an independent field in v1, so incomplete is a
 // conservative claim; only full action sequences may assert passed/failed.
 if(receipt.verdict!=='incomplete'&&(!completed||receipt.verdict!==(failed?'failed':'passed')))
  throw Error('Android device verdict differs from verified observations.');
 return {...receipt,integrityVerified:true,proofFidelity:'isolated-device-observed',capabilityGap:'accepted-qa-android-case-binding-unavailable'};
}

/** Check receipt coherence and two-container cleanup. The observer runs in
 * Worlds's image outside the source-built application image. */
export function verifyDeviceReceipt(value:unknown,revision:string):Record<string,unknown>{
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Device receipt is missing.');
 const receipt=value as Record<string,unknown>;
 if(receipt.platform==='android-emulator-v1')return verifyAndroidDeviceReceipt(receipt,revision);
 const {digest,...body}=receipt;
 if(receipt.kind!=='WorldsDeviceReceipt'||receipt.version!==1||receipt.revision!==revision
  ||typeof receipt.id!=='string'||!/^[a-f0-9-]{36}$/u.test(receipt.id)
  ||receipt.platform!=='linux-desktop-atspi-v2'
  ||receipt.observationTrust!=='worlds-sidecar-atspi'
  ||typeof receipt.app!=='string'||!receipt.app
  ||!Number.isSafeInteger(receipt.appPid)||Number(receipt.appPid)<1
  ||typeof receipt.containerId!=='string'||!/^[a-f0-9]{64}$/u.test(receipt.containerId)
  ||typeof receipt.observerId!=='string'||!/^[a-f0-9]{64}$/u.test(receipt.observerId)
  ||receipt.observerId===receipt.containerId
  ||typeof receipt.observerImage!=='string'||!sha.test(receipt.observerImage)
  ||typeof receipt.observerProgramDigest!=='string'||!sha.test(receipt.observerProgramDigest)
  ||typeof receipt.sourceDigest!=='string'||!sha.test(receipt.sourceDigest)
  ||typeof receipt.artifactDigest!=='string'||!sha.test(receipt.artifactDigest)
  ||!Array.isArray(receipt.plan)||receipt.plan.length<1||receipt.plan.length>32
  ||receipt.planDigest!==assuranceDigest(receipt.plan)
  ||digest!==assuranceDigest(body))throw Error('Device receipt identity or digest differs.');
 const cleanup=receipt.cleanup as Record<string,unknown>|undefined;
 if(cleanup?.status!=='closed'||cleanup.removed!==true||cleanup.containerId!==receipt.containerId
  ||cleanup.observerId!==receipt.observerId||cleanup.busRemoved!==true)
  throw Error('Device guest, observer or bus removal was not verified.');
 const actions=receipt.actions;
 if(!Array.isArray(actions)||actions.length>receipt.plan.length)throw Error('Device receipt action sequence is invalid.');
 let failed=false;
 for(let index=0;index<actions.length;index++){
  const event=actions[index] as Record<string,unknown>;
  const step=receipt.plan[index] as Record<string,unknown>;
  const action=event?.action as Record<string,unknown>|undefined;
  const observation=event?.observation as Record<string,unknown>|undefined;
  const oracle=event?.oracle as Record<string,unknown>|null|undefined;
  if(event?.sequence!==index+1||event.containerId!==receipt.containerId||event.observerId!==receipt.observerId
   ||!action||action.kind!==step?.kind
   ||assuranceDigest(action)!==assuranceDigest(Object.fromEntries(Object.entries(step).filter(([key])=>key!=='expected')))
   ||observation?.app!==receipt.app||observation.pid!==receipt.appPid
   ||assuranceDigest(observation.selector)!==assuranceDigest(action.selector))
   throw Error('Device receipt action does not match its reviewed step and running app.');
  if(step.kind==='observe'){
   if(!oracle||oracle.expected!==step.expected||oracle.observed!==observation.after||oracle.passed!==(oracle.expected===oracle.observed))
    throw Error('Device observation oracle differs from its raw observation.');
   if(!oracle.passed)failed=true;
  }else if(oracle!==null)throw Error('Device mutation carried an unexpected oracle.');
 }
 const expected=failed?'failed':actions.length===receipt.plan.length?'passed':'incomplete';
 if(receipt.verdict!==expected)throw Error('Device verdict differs from verified observations.');
 return {...receipt,integrityVerified:true,proofFidelity:'isolated-device-observed',capabilityGap:'accepted-qa-case-binding-unavailable'};
}
