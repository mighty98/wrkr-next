import {assuranceDigest} from '@thewrkr/worlds-core/assurance/assurance-intent';

const platforms=Object.freeze({'device-atspi':'linux-desktop-atspi-v2','device-android':'android-emulator-v1'});
const sourcePath=path=>typeof path==='string'&&path.length>0&&path.length<=1024&&!path.startsWith('/')&&!path.includes('\\')&&!path.includes('\0')&&!path.split('/').some(part=>!part||part==='.'||part==='..');
const cleanupError=cause=>Object.assign(new Error('Owned device cleanup remains unconfirmed.',{cause}),
 {code:'CLEANUP_UNCONFIRMED',...(cause?.mutationUncertain===true?{mutationUncertain:true}:{})});

/** Execute a reviewed native device node inside the ordinary admitted proof
 * job. Its job lease, deadline, cancellation and settlement are owned by the
 * same daemon/host journal as every other the wrkr assurance adapter. */
export function createRepositoryDeviceAssuranceAdapters(surfaces){
 if(!surfaces||typeof surfaces.deviceLaunch!=='function'||typeof surfaces.deviceAct!=='function'||typeof surfaces.deviceClose!=='function'||typeof surfaces.devicePlatforms!=='function')throw Error('Owned device surfaces are unavailable');
 // Register implementations before asynchronous surface initialization. Live
 // installed-image readiness remains enforced by surface launch and capability
 // projection; a startup snapshot here would permanently omit native adapters.
 return Object.entries(platforms).map(([id,platform])=>Object.freeze({
  id,roles:['trigger'],maximumCode:'executed',maximumFidelity:'real',
  async execute({source,input,signal}){
   if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).sort().join(',')!=='app,plan,platform,revision,sourcePaths'
    ||input.revision!==source.revision||input.platform!==platform||typeof input.app!=='string'||!input.app
    ||!Array.isArray(input.sourcePaths)||input.sourcePaths.length<1||input.sourcePaths.length>128
    ||input.sourcePaths.some(path=>!sourcePath(path))||new Set(input.sourcePaths).size!==input.sourcePaths.length
    ||!Array.isArray(input.plan)||input.plan.length<1||input.plan.length>32)
    throw Error('Reviewed device node differs from the admitted immutable source.');
   signal?.throwIfAborted();
   const planDigest=assuranceDigest(input.plan);
   let lease;
   try{lease=await surfaces.deviceLaunch(source,{revision:source.revision,platform,sourcePaths:input.sourcePaths,plan:input.plan},{signal});}
   catch(error){if(surfaces.activeFor?.(source))throw cleanupError(error);throw error;}
   if(!lease||typeof lease.id!=='string')throw cleanupError(Error('Device launch returned no closeable lease identity.'));
   let actionError=null,closeError=null,receipt=null;
   try{
    if(lease.kind!=='WorldsDeviceLease'||lease.revision!==source.revision||lease.platform!==platform||lease.app!==input.app||lease.planDigest!==planDigest)
     throw Error('Device launch changed the reviewed source, platform, app or plan.');
    for(const step of input.plan){
     signal?.throwIfAborted();
     const action=await surfaces.deviceAct(source,{revision:source.revision,deviceId:lease.id},{signal});
     if(action?.kind!=='WorldsDeviceAction'||action.deviceId!==lease.id||action.revision!==source.revision||action.planDigest!==planDigest)
      throw Error('Device action left its reviewed lease.');
     if(platform==='linux-desktop-atspi-v2'&&step.kind==='observe'&&action.event?.oracle?.passed===false)break;
    }
   }catch(error){actionError=error;}
   finally{try{receipt=await surfaces.deviceClose(source,{revision:source.revision,deviceId:lease.id});}catch(error){closeError=error;}}
   if(closeError)throw cleanupError(closeError);
   const {digest:receiptDigest,...receiptBody}=receipt??{};
   if(!receipt||receipt.kind!=='WorldsDeviceReceipt'||receipt.revision!==source.revision||receipt.platform!==platform
    ||receipt.id!==lease.id||receipt.app!==input.app||receipt.planDigest!==planDigest
    ||assuranceDigest(receipt.plan)!==planDigest||receiptDigest!==assuranceDigest(receiptBody))
    throw Error('Closed device receipt differs from the reviewed job.');
   const cleanup=receipt.cleanup;
   if(cleanup?.status!=='closed'||cleanup.removed!==true
    ||(platform==='linux-desktop-atspi-v2'
      ?cleanup.containerId!==receipt.containerId||cleanup.observerId!==receipt.observerId||cleanup.busRemoved!==true
      :cleanup.observerRemoved!==true||cleanup.emulatorRemoved!==true||cleanup.stageRemoved!==true))
    throw cleanupError(Error('Closed device receipt did not verify owned guest, observer and state removal.'));
   if(actionError||receipt.verdict==='incomplete')return {status:'blocked',evidence:receipt};
   const last=receipt.actions?.at(-1),observed=last?.oracle?.observed;
   if(typeof observed!=='string'||last.oracle?.expected!==input.plan[receipt.actions.length-1]?.expected)
    throw Error('Closed device receipt lacks its final reviewed observation.');
   return {status:receipt.verdict==='passed'?'passed':receipt.verdict==='failed'?'diverged':'blocked',output:observed,evidence:receipt};
  }
 }));
}
