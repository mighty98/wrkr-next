const links=new WeakSet();
/** Only a live owned service session can supply the closures in this in-process capability. */
export function liveServiceLink({backend,containerId,port,environment,isRunning}){
 if(!/^[a-f0-9]{64}$/u.test(containerId)||!Number.isSafeInteger(port)||port<1||port>65535||!/^[A-Z_][A-Z0-9_]{0,127}$/u.test(environment))throw Error('Invalid owned live service link');
 const alias='worlds-live-dependency';
 const attached=new Set();
 const value={environment:{[environment]:`http://${alias}:${port}`},containerId,port,
  async attach(network,signal){if(!isRunning())throw Error('Live dependency already closed');await backend.run(['network','connect','--alias',alias,network,containerId],{signal});attached.add(network);const result=JSON.parse(await backend.run(['inspect','--format','{{json .}}',containerId],{signal}));if(result.Id!==containerId||!result.State?.Running||!result.NetworkSettings?.Networks?.[network]?.Aliases?.includes(alias))throw Error('Live dependency network membership was not established');},
  async detach(network){if(!attached.has(network))return;try{await backend.run(['network','disconnect',network,containerId]);}catch(error){const ids=(await backend.run(['ps','-a','--no-trunc','--filter',`id=${containerId}`,'--format','{{.ID}}'])).trim().split(/\s+/u);if(ids.includes(containerId))throw error;}attached.delete(network);}
 };
 links.add(value);return Object.freeze(value);
}
export function requireLiveServiceLink(value){if(!links.has(value))throw Error('Live dependency requires a trusted owned service capability');return value;}
