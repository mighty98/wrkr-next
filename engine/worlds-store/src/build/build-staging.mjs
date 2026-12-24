import fs from 'node:fs';
import path from 'node:path';
export const DEFAULT_BUILD_STAGING_MAX_BYTES=3*1024**3;
export const BUILD_STAGING_CONTROL_BYTES=65536;
const amount=value=>{if(!Number.isSafeInteger(value)||value<0)throw new Error('Invalid build staging byte amount');return value;};
/** Single owned staging writer. Counts symlink bytes without following their targets. */
export class BuildStagingBudget {
 constructor({directory,maxBytes=DEFAULT_BUILD_STAGING_MAX_BYTES,controlBytes=BUILD_STAGING_CONTROL_BYTES}){
  amount(maxBytes);amount(controlBytes);if(maxBytes<=controlBytes)throw new Error('Build staging budget must preserve control headroom');
  const stat=fs.lstatSync(directory);if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Build staging root must be regular');
  this.directory=fs.realpathSync(directory);this.identity={dev:stat.dev,ino:stat.ino};this.maxBytes=maxBytes;this.controlBytes=controlBytes;
 }
 containsFile(file){
  const resolved=path.resolve(file),parts=[path.basename(resolved)];let parent=path.dirname(resolved),canonical;
  while(true){try{canonical=path.join(fs.realpathSync(parent),...parts);break;}catch(error){if(error.code!=='ENOENT')throw error;const next=path.dirname(parent);if(next===parent)throw error;parts.unshift(path.basename(parent));parent=next;}}
  return canonical===this.directory||canonical.startsWith(this.directory+path.sep);
 }
 async status(){
  const root=fs.lstatSync(this.directory);if(!root.isDirectory()||root.isSymbolicLink()||root.dev!==this.identity.dev||root.ino!==this.identity.ino)throw new Error('Build staging root identity changed');
  let retainedBytes=0,entries=0,files=0,symlinks=0;
  const visit=async(file,depth)=>{
   if(++entries>100000||depth>64)throw new Error('Build staging inventory bound exceeded');
   const stat=await fs.promises.lstat(file);
   if(stat.isFile()||stat.isSymbolicLink()){retainedBytes=amount(retainedBytes+amount(stat.size));if(stat.isSymbolicLink())symlinks++;else files++;return;}
   if(!stat.isDirectory())throw new Error('Build staging contains a special file');
   for(const name of await fs.promises.readdir(file))await visit(path.join(file,name),depth+1);
  };
  await visit(this.directory,0);
  const after=await fs.promises.lstat(this.directory);if(!after.isDirectory()||after.isSymbolicLink()||after.dev!==this.identity.dev||after.ino!==this.identity.ino)throw new Error('Build staging root identity changed');
  return {maxBytes:this.maxBytes,controlBytes:this.controlBytes,retainedBytes,availableWriteBytes:Math.max(0,this.maxBytes-this.controlBytes-retainedBytes),overBudget:retainedBytes+this.controlBytes>this.maxBytes,files,symlinks,scope:'Single staging directory logical file/symlink bytes with reserved control headroom; no target traversal, aggregate admission or physical-block guarantee'};
 }
 async complete(){const usage=await this.status();if(usage.retainedBytes>this.maxBytes)throw new Error('Build staging ceiling exceeded');this.closed=true;this.controlBytes=0;return {...usage,controlBytes:0,availableWriteBytes:this.maxBytes-usage.retainedBytes,overBudget:false,admissionClosed:true};}
 async admit(additionalBytes){if(this.closed)throw new Error('Build staging admission is closed');amount(additionalBytes);const usage=await this.status();if(this.closed)throw new Error('Build staging admission is closed');if(usage.overBudget||additionalBytes>usage.availableWriteBytes)throw Object.assign(new Error('Build staging byte quota exhausted'),{code:'BUILD_STAGING_FULL'});return usage;}
}
