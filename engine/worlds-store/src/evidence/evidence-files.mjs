import fs from 'node:fs';
import path from 'node:path';
const amount=value=>{if(!Number.isSafeInteger(value)||value<0)throw new Error('Invalid evidence storage byte amount');return value;};
export function scanEvidenceFiles(directory){let blobBytes=0,blobFiles=0,journalBytes=0;const regular=file=>{const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())throw new Error('Evidence inventory contains a non-regular file');return amount(stat.size);};
  const blobs=path.join(directory,'blobs');let stat;try{stat=fs.lstatSync(blobs);}catch(error){if(error.code!=='ENOENT')throw error;}if(stat){if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Evidence blob directory must be regular');const names=fs.readdirSync(blobs);if(names.length>100000)throw new Error('Evidence inventory exceeds bounds');for(const name of names){blobBytes=amount(blobBytes+regular(path.join(blobs,name)));blobFiles++;}}
  try{journalBytes=regular(path.join(directory,'evidence.jsonl'));}catch(error){if(error.code!=='ENOENT')throw error;}
  return {blobBytes,blobFiles,journalBytes,retainedBytes:amount(blobBytes+journalBytes)};
 }
