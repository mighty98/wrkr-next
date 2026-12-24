/** A code-free callback control shared by module and argument mocks. The
 * registry exists only inside a v2 scenario and never issues graph closure. */
export function callbackControllerExpression(nonce: string): string {
  return `globalThis[Symbol.for(${JSON.stringify(`resolve.callback-controller.${nonce}`)})]`;
}

export function callbackCaptureSource(nonce: string, strictJson: string): string {
  return `if(outcome.kind==="capture-argument"){const controller=${callbackControllerExpression(nonce)};if(!controller)throw new Error("Capturing a callback requires an InvocationPlan v2 scenario");controller.capture(outcome,args,path);return ${strictJson}(outcome.value,path+"<return>")}`;
}

/** Generated alongside the scenario's existing control trace/context/error
 * machinery. Target callback exceptions are observations, but invalid controls
 * latch a failure even when the product catches their thrown errors. */
export function ownedCallbackControllerSource(nonce: string): string {
  return `const capturedCallbacks=new Map();
const callbackGenerations=new Map();
const callbackScope=()=>{const scope=resolveContext.getStore();return scope?{stepId:scope.stepId,...(scope.laneId?{laneId:scope.laneId}:{})}:{}};
const callbackController=Object.freeze({
  capture(outcome,args,registrationPath){
    if(capturedCallbacks.has(outcome.slot))throw controlError("Callback slot '"+outcome.slot+"' is already registered; release it explicitly before replacing it");
    let candidate=args[outcome.index];
    for(const segment of outcome.path){
      if(candidate===null||candidate===undefined||!Object.prototype.hasOwnProperty.call(candidate,segment))throw controlError("Callback capture path is unavailable for slot '"+outcome.slot+"'");
      const descriptor=Object.getOwnPropertyDescriptor(candidate,segment);
      if(!descriptor||!("value" in descriptor))throw controlError("Callback capture requires data properties; accessor semantics need an explicit adapter");
      candidate=descriptor.value;
    }
    if(typeof candidate!=="function")throw controlError("Callback capture target for slot '"+outcome.slot+"' is not callable");
    const generation=(callbackGenerations.get(outcome.slot)??0)+1;
    callbackGenerations.set(outcome.slot,generation);
    capturedCallbacks.set(outcome.slot,{candidate,generation,registrationPath});
    controlTrace.push({kind:"callback-captured",slot:outcome.slot,generation,registrationPath,argumentIndex:outcome.index,memberPath:outcome.path,...callbackScope()});
  },
  async invoke(slot,args){
    const item=capturedCallbacks.get(slot);
    if(!item)throw controlError("Callback slot '"+slot+"' is not registered");
    controlTrace.push({kind:"callback-invoked",slot,generation:item.generation,registrationPath:item.registrationPath,...callbackScope()});
    return await Reflect.apply(item.candidate,undefined,args);
  },
  release(slot){
    const item=capturedCallbacks.get(slot);
    if(!item)throw controlError("Callback slot '"+slot+"' is not registered");
    capturedCallbacks.delete(slot);
    controlTrace.push({kind:"callback-released",slot,generation:item.generation,...callbackScope()});
    return {slot,generation:item.generation};
  }
});
Object.defineProperty(globalThis,Symbol.for(${JSON.stringify(`resolve.callback-controller.${nonce}`)}),{value:callbackController,writable:false,configurable:false});
`;
}
