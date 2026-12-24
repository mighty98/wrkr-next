import {createHash} from 'node:crypto';
import {posix} from 'node:path';
import {canonicalAssuranceJson} from '@thewrkr/worlds';
import {requireObservedRustWorkspaceTargets,type ObservedRustWorkspaceTargets} from './rust-workspace-targets.js';
import type {RustObservedWorkspaceTargets} from '@thewrkr/worlds/rust-workspace-targets';
type Package=RustObservedWorkspaceTargets['packages'][number];
export interface RustWorkspaceTopology {revision:string;digest:string;evidenceDigest:string;modelCount:number}
const trusted=new WeakSet<RustWorkspaceTopology>();const retained=new WeakMap<RustWorkspaceTopology,ReadonlyMap<string,Package|null>>();
/** Every handle is admitted against its current source grant before this step.
 * Re-observing identical compiler facts changes provenance, not graph meaning. */
export function createRustWorkspaceTopologyAccumulator(revision:string){
 const models=new Set<string>(),observations=createHash('sha256'),packages=new Map<string,Package|null>();
 return {
  add(handle:ObservedRustWorkspaceTargets){
   const packet=requireObservedRustWorkspaceTargets(handle,revision);
   observations.update(canonicalAssuranceJson({model:handle.modelDigest,node:handle.nodeReceiptDigest,adapter:handle.adapterEvidenceDigest})+'\n');
   if(models.has(handle.modelDigest))return;
   models.add(handle.modelDigest);
   for(const pkg of packet.packages){const prior=packages.get(pkg.manifestPath);if(prior===undefined)packages.set(pkg.manifestPath,pkg);else if(prior!==null&&canonicalAssuranceJson(prior)!==canonicalAssuranceJson(pkg))packages.set(pkg.manifestPath,null);}
  },
  finish(){
   const hash=(rows:string[])=>'sha256:'+createHash('sha256').update(rows.length?rows.sort().join('\n')+'\n':'').digest('hex');
   const value=Object.freeze({revision,digest:hash([...models].map(model=>canonicalAssuranceJson({model}))),evidenceDigest:'sha256:'+observations.copy().digest('hex'),modelCount:models.size});
   trusted.add(value);retained.set(value,new Map(packages));return value;
  }
 };
}
export function rustWorkspaceTopologyFor(value:RustWorkspaceTopology|undefined,revision:string){if(!value)return undefined;if(!trusted.has(value)||value.revision!==revision)throw Error('Rust workspace topology lacks admitted provenance.');return value;}
export function rustObservedPackageContext(value:RustWorkspaceTopology,manifestPath:string,sourcePaths:ReadonlySet<string>){
 const packages=retained.get(value);if(!packages)throw Error("Rust topology lacks admitted model.");return deriveRustWorkspacePackageContext(packages,manifestPath,sourcePaths);
}
/** Pure observed target mapping; this does not create an admitted graph handle. */
export function deriveRustWorkspacePackageContext(packages:ReadonlyMap<string,Package|null>,manifestPath:string,sourcePaths:ReadonlySet<string>){
 const pkg=packages.get(manifestPath);if(!pkg)return undefined;
 const libraries=pkg.targets.filter(t=>/^[A-Za-z_]\w*$/u.test(t.name)&&t.kinds.some(k=>['lib','rlib','dylib','staticlib','cdylib','proc-macro'].includes(k))&&sourcePaths.has(t.sourcePath));
 const library=libraries.length===1?{name:libraries[0]!.name,path:libraries[0]!.sourcePath,manifestPath}:undefined;
 const dependencies:Record<string,{path:string;conditional:boolean;manifestPaths:string[]}>=Object.create(null),ambiguous=new Set<string>();
 for(const dependency of pkg.dependencies){if(dependency.path===null)continue;const targetManifest=posix.join(dependency.path,'Cargo.toml'),target=packages.get(targetManifest);if(!target||target.name!==dependency.name)continue;const candidates=target.targets.filter(t=>/^[A-Za-z_]\w*$/u.test(t.name)&&t.kinds.some(k=>['lib','rlib','dylib','staticlib','cdylib','proc-macro'].includes(k))&&sourcePaths.has(t.sourcePath));if(candidates.length!==1)continue;const alias=(dependency.rename??candidates[0]!.name).replaceAll('-','_');const candidate={path:candidates[0]!.sourcePath,conditional:dependency.optional||dependency.target!==null||dependency.kind==='dev'||dependency.kind==='build'||candidates[0]!.requiredFeatures.length>0,manifestPaths:[manifestPath,targetManifest]};if(dependencies[alias]&&canonicalAssuranceJson(dependencies[alias])!==canonicalAssuranceJson(candidate)){ambiguous.add(alias);continue;}dependencies[alias]=candidate;}
 for(const alias of ambiguous)delete dependencies[alias];return {library,dependencies};
}

/** Complete observed target inventory, including separate binary and library roots. */
export function rustObservedCrateRoots(value:RustWorkspaceTopology){
 const packages=retained.get(value);if(!packages)throw Error('Rust topology lacks admitted model.');
 return [...packages.values()].flatMap(pkg=>pkg?pkg.targets.map(target=>({path:target.sourcePath,manifestPath:pkg.manifestPath})):[]);
}
