import {isDeepStrictEqual} from 'node:util';
import {verifyExecutionInputSubset,type ExecutionInputInventory} from './execution-input-manifest.js';
import {verifySymlinkModeProjection} from './input-platform-projection.js';

type PlacedInput={placement:'host-bind'|'linux-volume';inventory:ExecutionInputInventory;origin?:ExecutionInputInventory|undefined};

/** Subset identity is checked in the common source coordinate. Distinct runtime
 * coordinates remain explicit; only actual scenario execution can show parity.
 * Callers authenticate manifests and require owned-resource cleanup separately.
 */
export function verifyPlacedInputSubset(reference:PlacedInput,selected:PlacedInput,requiredPaths:readonly string[]){
  const source=(input:PlacedInput)=>{
    if(input.placement==='host-bind'){
      if(input.origin)throw new Error('Host placement cannot declare native conversion');
      return input.inventory;
    }
    if(!input.origin)throw new Error('Native placement requires its source inventory');
    if(input.origin.executionTree.inventoryMode!==input.inventory.executionTree.inventoryMode
      ||!isDeepStrictEqual(input.origin.sourcePaths,input.inventory.sourcePaths))throw new Error('Placement reclassifies input inventory');
    const projection=verifySymlinkModeProjection(input.origin.entries,input.inventory.entries,input.inventory.sourcePaths,input.inventory.executionTree.inventoryMode,0o777);
    if(!isDeepStrictEqual(projection.origin,input.origin.executionTree)||!isDeepStrictEqual(projection.target,input.inventory.executionTree))throw new Error('Placement commitment mismatch');
    return input.origin;
  };
  const referenceSource=source(reference),selectedSource=source(selected);
  if(reference.placement===selected.placement)return verifyExecutionInputSubset(reference.inventory,selected.inventory,requiredPaths);
  const subset=verifyExecutionInputSubset(referenceSource,selectedSource,requiredPaths);
  return {...subset,claim:'placement-projected-input-subset-only' as const,
    referencePlacement:reference.placement,selectedPlacement:selected.placement,
    referenceOriginRootSha256:subset.referenceRootSha256,selectedOriginRootSha256:subset.selectedRootSha256,
    referenceRootSha256:reference.inventory.executionTree.rootSha256,
    selectedRootSha256:selected.inventory.executionTree.rootSha256};
}
