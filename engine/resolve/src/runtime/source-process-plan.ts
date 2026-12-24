import { z } from "zod";
import { ownedDataObservationPrelude } from "../evidence/data-observation.js";

const name = z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/u);
const member = name.refine(value => !["__proto__", "prototype", "constructor"].includes(value));
const argument = z.unknown().refine(value => {
  try {
    return JSON.stringify(value, (_key, item) => {
      if (typeof item === "number" && !Number.isFinite(item)) throw new Error("Nonfinite JSON argument");
      return item;
    }) !== undefined;
  } catch { return false; }
}, "Source arguments must preserve finite JSON data without coercion.");
const shared = { id: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/u), arguments: z.array(argument).max(32), saveAs: name.optional(),
  onError: z.enum(['stop','continue']).optional().describe('Default stop. Explicit continue retains the thrown outcome and executes the next call in the same process; it does not turn the error into success.') };
const call = z.discriminatedUnion("op", [
  z.object({ ...shared, op: z.literal("call-source"), modulePath: z.string().min(1).max(500), exportPath: z.array(member).min(1).max(8) }).strict(),
  z.object({ ...shared, op: z.literal("call-handle"), receiver: name, memberPath: z.array(member).min(1).max(8) }).strict(),
]);
export const sourceProcessPlanSchema = z.object({
  schemaVersion: z.literal(1),
  steps: z.array(call).min(1).max(64),
  cleanup: z.array(call.refine(step => step.onError === undefined, 'Cleanup always attempts every call; onError applies only to main steps.')).max(16),
  observe: z.object({ stepId: shared.id, sourcePaths: z.array(z.string().min(1).max(500)).min(1).max(16), callSites: z.boolean().optional(), returnSites: z.boolean().optional(), profileStartup: z.boolean().optional(), traceOwnedFiles: z.boolean().optional() }).strict().optional(),
  databaseObservation: z.object({ driver: z.literal("postgres-jsonlog"),
    connectionEnvironment: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/u)).min(1).max(8),
  }).strict().optional(),
}).strict();
export type SourceProcessPlan = z.infer<typeof sourceProcessPlanSchema>;

/** Runner diagnostics, never a substitute for completed invocation evidence. */
export function sourceProcessDiagnostics(stderr: string, marker: string, plan: SourceProcessPlan) {
  const phases = ['resolve-target','import-source','materialize-arguments','call-target','capture-result'];
  const eventSchema = z.object({id: shared.id, phase: z.string().refine(value => phases.includes(value.replace(/^failed:/u,''))), elapsedMs: z.number().int().nonnegative()}).strict();
  const ids = new Set([...plan.steps,...plan.cleanup].map(step=>step.id));
  const events: Array<z.infer<typeof eventSchema>> = [], gaps: string[] = [];
  const prefix = `${marker}:progress:`;
  for (const line of stderr.split(/\r?\n/u)) {
    if (!line.startsWith(prefix)) continue;
    if (events.length + gaps.length >= 640) {gaps.push('Diagnostic event limit exceeded.');break;}
    try {
      const event = eventSchema.parse(JSON.parse(line.slice(prefix.length)));
      if (!ids.has(event.id) || event.elapsedMs < (events.at(-1)?.elapsedMs ?? 0)) throw new Error('Invalid diagnostic sequence.');
      events.push(event);
    } catch {gaps.push('Invalid source diagnostic event; raw execution remains authoritative.');}
  }
  return {claim:'source-runner-phase-diagnostics' as const,certifies:false as const,events,gaps};
}

/** Calls actual source exports and retained production handles. There is no
 * application code string, mock function, replacement ORM or inline evaluator
 * in this plan. This is an execution adapter, not proof-admission authority. */
export function sourceProcessProgram(plan: SourceProcessPlan, environment: Record<string, string | null>, marker: string, supervisedEnvironmentKeys: string[] = []): string {
  if (plan.cleanup.some(step => step.onError !== undefined)) throw new Error('Cleanup always attempts every call; onError applies only to main steps.');
  if (supervisedEnvironmentKeys.some(key => typeof environment[key] !== "string" || !/^[A-Z][A-Z0-9_]*$/u.test(key))) throw new Error("Supervised source environment must name explicit frozen connection bindings.");
  if (plan.observe && (!plan.steps.some(step => step.id === plan.observe!.stepId) || new Set(plan.observe.sourcePaths).size !== plan.observe.sourcePaths.length)) throw new Error("Source observation requires one declared action and unique source paths.");
  const ids = new Set<string>(), handles = new Set<string>();
  const requireHandles = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { value.forEach(requireHandles); return; }
    const record = value as Record<string, unknown>;
    if (Object.keys(record).join(",") === "$resolveSlot") {
      if (typeof record.$resolveSlot !== "string" || !handles.has(record.$resolveSlot)) throw new Error("Source plan references a handle before its producer.");
    } else Object.values(record).forEach(requireHandles);
  };
  for (const step of [...plan.steps, ...plan.cleanup]) {
    if (ids.has(step.id)) throw new Error(`Duplicate source-process step: ${step.id}`);
    ids.add(step.id);
    if (step.op === "call-handle" && !handles.has(step.receiver)) throw new Error(`Source plan receiver has no preceding producer: ${step.receiver}`);
    step.arguments.forEach(requireHandles);
    if (step.saveAs) {
      if (handles.has(step.saveAs)) throw new Error(`Source plan overwrites retained handle: ${step.saveAs}`);
      handles.add(step.saveAs);
    }
  }
  return `${ownedDataObservationPrelude()}
const plan=JSON.parse(${JSON.stringify(JSON.stringify(plan))});
const environment=JSON.parse(${JSON.stringify(JSON.stringify(environment))});
const supervisedEnvironmentKeys=new Set(${JSON.stringify(supervisedEnvironmentKeys)});
for(const [key,value] of Object.entries(environment)){if(supervisedEnvironmentKeys.has(key)){if(typeof process.env[key]!=='string')throw new Error('Missing supervisor connection binding');}else if(value===null)delete process.env[key];else process.env[key]=value;}
const slots=new Map(),modules=new Map(),observations=[],cleanup=[];
const sourceTraceStarted=performance.now();
const sourceProgress=(id,phase)=>process.stderr.write(${JSON.stringify(marker + ":progress:")}+JSON.stringify({id,phase,elapsedMs:Math.round(performance.now()-sourceTraceStarted)})+'\\n');
const failures=new WeakMap();
const fault=error=>{const detail=error&&typeof error==='object'?failures.get(error):null;const value=detail?.error??error;return{name:String(value?.name??'Error'),message:String(value?.message??value),code:value?.code==null?null:String(value.code),phase:detail?.phase??'adapter'};};
const materialize=value=>{
  if(value===null||typeof value!=='object')return value;
  if(Array.isArray(value))return value.map(materialize);
  const keys=Object.keys(value).sort().join(',');
  if(keys==='$resolveSlot'){
    if(!slots.has(value.$resolveSlot))throw new Error('Resolve source plan references unavailable handle '+value.$resolveSlot);
    return slots.get(value.$resolveSlot);
  }
  if(keys==='$resolveDate'){
    if(!['number','string'].includes(typeof value.$resolveDate))throw new Error('Resolve source plan Date requires milliseconds or an ISO string');
    const date=new Date(value.$resolveDate);if(!Number.isFinite(date.getTime()))throw new Error('Resolve source plan has invalid Date');return date;
  }
  return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,materialize(item)]));
};
const invoke=async step=>{
  let phase='resolve-target';const at=next=>{phase=next;sourceProgress(step.id,next);};try{
  at('resolve-target');
  let owner,path;
  if(step.op==='call-source'){
    at('import-source');
    if(!modules.has(step.modulePath))modules.set(step.modulePath,await import('file:///work/'+step.modulePath.split('/').map(encodeURIComponent).join('/')));
    owner=modules.get(step.modulePath);path=step.exportPath;
  }else{if(!slots.has(step.receiver))throw new Error('Resolve source plan references unavailable receiver '+step.receiver);owner=slots.get(step.receiver);path=step.memberPath;}
  at('resolve-target');for(const member of path.slice(0,-1))owner=owner?.[member];
  const target=owner?.[path.at(-1)];
  if(typeof target!=='function')throw new Error('Resolve source plan target is not callable: '+step.id);
  at('materialize-arguments');const args=materialize(step.arguments);
  at('call-target');let result;
  ${plan.observe ? `if(step.id===${JSON.stringify(plan.observe.stepId)}){
debugger;
try{result=await Reflect.apply(target,owner,args);}finally{
debugger;
}
}else result=await Reflect.apply(target,owner,args);` : "result=await Reflect.apply(target,owner,args);"}
  at('capture-result');
  if(step.saveAs){if(slots.has(step.saveAs))throw new Error('Resolve source plan overwrote live handle '+step.saveAs);slots.set(step.saveAs,result);return{$resolveType:'retained',slot:step.saveAs};}
  return normalize(result);
  }catch(error){sourceProgress(step.id,'failed:'+phase);const wrapper=new Error('Source invocation failed');failures.set(wrapper,{error,phase});throw wrapper;}
};
let failed=false;
try{for(const step of plan.steps){try{observations.push({id:step.id,outcome:'returned',value:await invoke(step)});}catch(error){observations.push({id:step.id,outcome:'threw',error:fault(error)});failed=true;if(step.onError!=='continue')break;}}}
finally{for(const step of plan.cleanup){try{cleanup.push({id:step.id,outcome:'returned',value:await invoke(step)});}catch(error){cleanup.push({id:step.id,outcome:'threw',error:fault(error)});}}}
process.stdout.write(${JSON.stringify(marker)}+Buffer.from(JSON.stringify({schemaVersion:1,valueEncoding:'resolve-data-observation@1',steps:observations,cleanup,invocationFailed:failed,observationGaps:resolveDataObservation.failures})).toString('base64')+'\\n');
`;
}
