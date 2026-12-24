import { assuranceDigest } from '@thewrkr/worlds-contracts/assurance-json';
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const keys = (value, names) => object(value) && Object.keys(value).sort().join(',') === names.split(',').sort().join(',');
const text = (value, max, empty = false) => typeof value === 'string' && (empty || value.length > 0) && value.length <= max && !/[\x00-\x1f\x7f]/u.test(value);
const sha = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
export const appleIosVmPlatform = 'ios-simulator-aws-vm-v1';
export function validAppleIosVmIdentity(value) {
  return keys(value, 'preparedImageDigest,guestPreparationDigest,hardwareModelDigest,simulatorRuntime,deviceType')
    && sha(value.preparedImageDigest) && sha(value.guestPreparationDigest) && sha(value.hardwareModelDigest)
    && text(value.simulatorRuntime, 256) && text(value.deviceType, 256);
}
export function reviewAppleIosVmSteps(value) {
  if (!Array.isArray(value) || !value.length || value.length > 32) throw Error('A bounded host-framebuffer device plan is required.');
  for (const step of value) {
    if (!object(step) || !['press','observe'].includes(step.kind)
      || !keys(step, `kind,selector${step.kind === 'observe' ? ',expected' : ''}`)
      || !keys(step.selector, 'text') || !text(step.selector.text, 256)
      || step.kind === 'observe' && (!text(step.expected, 4096) || step.expected !== step.selector.text)) throw Error('The iOS action differs from the reviewed visual language.');
  }
  if (value.at(-1).kind !== 'observe') throw Error('An iOS visual plan must end in an observation.');
  return value;
}
export function validAppleIosVmCasePlan(value) {
  try {
    return keys(value, 'revision,platform,surface,buildScriptPath,app,plan,observationBasis,vmIdentity')
      && value.platform === appleIosVmPlatform && value.surface === 'ios-simulator'
      && value.observationBasis === 'host-framebuffer' && validAppleIosVmIdentity(value.vmIdentity)
      && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(value.revision)
      && /^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*)+$/u.test(value.app)
      && text(value.buildScriptPath, 512) && value.buildScriptPath.endsWith('.sh')
      && !value.buildScriptPath.startsWith('/') && !value.buildScriptPath.includes('\\')
      && !value.buildScriptPath.split('/').some(part => !part || part === '.' || part === '..')
      && !!reviewAppleIosVmSteps(value.plan);
  } catch { return false; }
}
/** A host framebuffer claim is checked against the exact reviewed visual plan.
 * Guest accessibility trees and bundle assertions are deliberately not accepted. */
export function observedAppleIosVmVerdict(plan, result) {
  if (!validAppleIosVmCasePlan(plan)
    || !keys(result, 'observationBasis,isolation,beforeDigest,afterDigest,passed,observations,vmIdentity,cleanup')
    || result.observationBasis !== 'host-framebuffer' || result.isolation !== 'macos-vz-guest-v1'
    || !sha(result.beforeDigest) || !sha(result.afterDigest) || typeof result.passed !== 'boolean'
    || assuranceDigest(result.vmIdentity) !== assuranceDigest(plan.vmIdentity)
    || !keys(result.cleanup, 'vmStopped,disposableDisksRemoved')
    || result.cleanup.vmStopped !== true || result.cleanup.disposableDisksRemoved !== true
    || !Array.isArray(result.observations) || result.observations.length !== plan.plan.length)
    throw Error('The iOS host observer does not bind the reviewed guest identity and cleanup.');
  let passed = true;
  for (let index = 0; index < plan.plan.length; index++) {
    const step = plan.plan[index], observed = result.observations[index];
    if (!keys(observed, `kind,selector,beforeDigest,afterDigest,matchedTextCount${step.kind === 'observe' ? ',observedValue' : ''}`)
      || observed.kind !== step.kind || assuranceDigest(observed.selector) !== assuranceDigest(step.selector)
      || !sha(observed.beforeDigest) || !sha(observed.afterDigest) || observed.matchedTextCount !== 1
      || step.kind === 'observe' && observed.observedValue !== step.selector.text
      || step.kind === 'observe' && !text(observed.observedValue, 4096, true)
      || index === 0 && observed.beforeDigest !== result.beforeDigest
      || index === plan.plan.length - 1 && observed.afterDigest !== result.afterDigest)
      throw Error('The iOS host framebuffer trace differs from the reviewed action.');
    if (step.kind === 'observe' && observed.observedValue !== step.expected) passed = false;
  }
  if (result.passed !== passed) throw Error('The iOS claimed verdict differs from its observed visual values.');
  return passed ? 'passed' : 'failed';
}
