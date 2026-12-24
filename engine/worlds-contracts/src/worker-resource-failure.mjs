// These fixed operator actions cross the public boundary; raw engine errors,
// repository paths, private receipts and backend credentials never do.
const failures=Object.freeze({
  BUILD_STORAGE_PRESSURE:[503,'worker-storage-pressure',true,'Owned worker storage is below its configured admission headroom.','Reclaim eligible owned worker caches or increase worker storage, then retry the same request.'],
  STORAGE_CLEANUP_UNCONFIRMED:[503,'worker-storage-cleanup-unconfirmed',false,'Owned worker storage cleanup remains unconfirmed.','Reconcile retained owned resource cleanup before retrying.'],
  BUILD_MEMORY_PRESSURE:[503,'worker-memory-pressure',true,'Docker host memory is below compiler allocation and operator reserve.','Wait for worker memory to become available or increase worker capacity, then retry the same request.'],
  BUILD_CPU_CAPACITY_EXCEEDED:[503,'worker-cpu-capacity-exceeded',false,'Compiler CPU allocation exceeds Docker engine capacity.','Reduce the operator compiler CPU allocation or increase worker CPU capacity.'],
  BUILD_PHYSICAL_CAPACITY_UNAVAILABLE:[503,'worker-physical-capacity-unavailable',true,'Docker host physical capacity could not be established.','Restore the owned worker capacity observer and backend access, then retry.'],
  IMAGE_WRITE_STORAGE_PRESSURE:[503,'worker-image-storage-pressure',true,'Owned image storage is below its configured admission headroom.','Reclaim eligible owned storage or increase worker capacity, then retry the same request.'],
  IMAGE_WRITE_STORAGE_BUSY:[503,'worker-image-storage-busy',true,'Another owned operation holds image storage admission.','Wait for the active owned storage operation to settle, then retry.'],
  IMAGE_WRITE_TRANSPORT_UNSUPPORTED:[503,'worker-image-transport-unsupported',false,'The configured backend does not support verifiable image transfer.','Configure a supported owned image transport before retrying.'],
  IMAGE_WRITE_AMBIGUOUS:[503,'worker-image-write-ambiguous',false,'The owned image write outcome remains uncertain.','Reconcile the retained owned image operation before retrying.'],
  IMAGE_WRITE_RECOVERY_REQUIRED:[503,'worker-image-recovery-required',false,'An owned image operation requires recovery.','Recover the retained owned image operation before retrying.'],
  IMAGE_WRITE_INPUT_RETENTION_UNSUPPORTED:[503,'worker-image-input-retention-unsupported',false,'The worker cannot retain the required image operation input.','Configure supported durable owned image input retention before retrying.'],
  IMAGE_WRITE_FAILED:[503,'worker-image-write-failed',false,'The owned image write failed.','Inspect the retained private worker operation and reconcile cleanup before retrying.'],
  IMAGE_WRITE_IDENTITY_MISMATCH:[503,'worker-image-identity-mismatch',false,'The owned image identity differs from the admitted operation.','Reconcile the owned engine and image identity before retrying.']
});
export function workerResourceFailure(code){
  if(typeof code!=='string'||!Object.hasOwn(failures,code))return null;
  const [status,category,retryable,error,nextAction]=failures[code];
  return {status,error,code,details:{category,retryable,nextAction}};
}
