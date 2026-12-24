import {createHash} from 'node:crypto';
import {readdirSync,readFileSync,lstatSync} from 'node:fs';

// Conservative executable implementation closure, not a repository revision or
// a retry nonce. Relative source names and bytes make frozen copies identical.
// Include native instrumentation and the wire/retention/executor contracts.
function implementationGeneration(){
 const roots=[['worker/src/',new URL('../',import.meta.url)],['core/src/',new URL('../../../worlds-core/src/',import.meta.url)],['contracts/src/',new URL('../../../worlds-contracts/src/',import.meta.url)],['intake/src/',new URL('../../../worlds-intake/src/',import.meta.url)],['storage/src/',new URL('../../../worlds-store/src/',import.meta.url)]];
 const paths=[];
 function collect(prefix,directory){
  for(const entry of readdirSync(directory,{withFileTypes:true})){
   if(entry.isSymbolicLink())throw Error('Native acquisition implementation closure cannot contain symbolic links');
   const relative=prefix+entry.name,url=new URL(entry.name+(entry.isDirectory()?'/':''),directory);
   if(entry.isDirectory())collect(relative+'/',url);
   else if(entry.isFile()&&!entry.name.endsWith('.d.mts'))paths.push([relative,url]);
  }
 }
 for(const [prefix,directory]of roots)collect(prefix,directory);
 // Package exports and locked dependency selection affect which implementation
 // executes even when the source file inventory itself is unchanged.
 const packageRoot=new URL('../../../../',import.meta.url);
 for(const relative of ['package.json','packages/worlds-worker/package.json','packages/worlds-core/package.json','packages/worlds-contracts/package.json','packages/worlds-intake/package.json','packages/worlds-store/package.json','npm-shrinkwrap.json','package-lock.json']){
  const url=new URL(relative,packageRoot);let stat;try{stat=lstatSync(url);}catch(error){if(error.code==='ENOENT'&&relative!=='package.json')continue;throw error;}
  if(!stat.isFile()||stat.isSymbolicLink())throw Error('Native acquisition package binding must be a regular file');paths.push(['package/'+relative,url]);
 }
 paths.sort(([a],[b])=>a<b?-1:a>b?1:0);
 const digest=createHash('sha256').update('worlds-static-native-implementation-v1\0');
 for(const [path,url]of paths){const bytes=readFileSync(url);digest.update(path).update('\0').update(String(bytes.length)).update('\0').update(bytes).update('\0');}
 return Object.freeze({version:1,implementationDigest:'sha256:'+digest.digest('hex')});
}
export const goNativeAcquisitionGeneration=implementationGeneration();
