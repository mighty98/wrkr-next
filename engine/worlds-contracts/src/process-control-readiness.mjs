const names = ['shim','jvm','dotnet','dotnetGuid'];
const sha = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
export function validProcessControlGuests(value) {
  return !!value && typeof value === 'object' && value.version === 1
    && typeof value.engineId==='string' && value.engineId.length>0 && value.engineId.length<=256
    && ['amd64','arm64',null].includes(value.architecture)
    && value.guests && typeof value.guests === 'object'
    && Object.keys(value.guests).sort().join(',') === [...names].sort().join(',')
    && names.every(name => value.guests[name] === null || (sha(value.guests[name]?.digest) && sha(value.guests[name]?.sourceDigest) && sha(value.guests[name]?.buildKey)));
}
export function requireProcessControlGuests(value, required) {
  if (!required.length) return;
  if (!validProcessControlGuests(value) || value.architecture === null
    || required.some(name => !names.includes(name) || !value.guests[name]))
    throw Object.assign(Error('The exact process-control guests required by this proof are not installed. Prepare the proof host before execution.'), {code:'PROCESS_CONTROL_GUEST_UNAVAILABLE'});
}
/** Graph-level preflight checks only the common guest. Source discovery owns
 * the language/runtime-specific requirements; file extensions grant nothing. */
export function graphRequiresProcessControl(graph) {
  return graph?.nodes?.some(node => {
    const input = node?.input;
    if (node?.driverId === 'http-service' && input?.processWorld !== undefined) return true;
    if (node?.driverId !== 'repository-runtime' || !input?.world) return false;
    return input.world.clock != null || input.world.randomSeed != null;
  }) === true;
}
