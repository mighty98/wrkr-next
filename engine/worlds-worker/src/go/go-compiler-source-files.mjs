import {createGoSourceBytes,goCompilerSourceFileIdentityKey} from '../../../worlds-contracts/src/go-compiler-source-file.mjs';
const fail=()=>{throw Error('Compiler source file capture differs from selected native evidence');};
const digest=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x);
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const relative=x=>typeof x==='string'&&x.length>0&&x.length<=4096&&!x.startsWith('/')&&!/[\\\0\r\n]/u.test(x)&&x.split('/').every(p=>p&&p!=='.'&&p!=='..');
/** Read only collector-owned digest names. Host paths are never dependencies. */
export async function readGoCompilerSourceFiles({backend,session,capability,signal,requestedUnitKeys}){
 if(requestedUnitKeys!==undefined&&(!Array.isArray(requestedUnitKeys)||requestedUnitKeys.length<1||requestedUnitKeys.length>32||new Set(requestedUnitKeys).size!==requestedUnitKeys.length||!requestedUnitKeys.every(digest)))fail();
 const requested=requestedUnitKeys===undefined?undefined:new Set(requestedUnitKeys);
 if(capability===undefined)return undefined;if(capability!=='1')fail();
 const raw=await backend.run(['exec',session.receipt.name,'cat','/pw-go-compiler-source-files.json'],{signal,timeout:15000,maxBuffer:4194304}),index=JSON.parse(raw);
 if(!exact(index,['kind','version','files','omitted'])||index.kind!=='GoCompilerSourceFiles'||index.version!==1||!Array.isArray(index.files)||!Array.isArray(index.omitted)||index.files.length+index.omitted.length>8192)fail();
 const seen=new Set(),payloads=new Map(),files=[];let bytes=0;
 for(const [rows,keys] of [[index.files,['package','packageSourceDigest','path','fileDigest','bytes']],[index.omitted,['package','packageSourceDigest','path','fileDigest','reason']]])for(const row of rows){if(!exact(row,keys)||!relative(row.package)||!relative(row.path)||!digest(row.packageSourceDigest)||!digest(row.fileDigest))fail();const identity=JSON.stringify([row.package,row.packageSourceDigest,row.path,row.fileDigest]);if(seen.has(identity))fail();seen.add(identity);}
 for(const row of index.omitted)if(typeof row.reason!=='string'||!row.reason||row.reason.length>256)fail();
 for(const row of index.files){signal?.throwIfAborted();if(!Number.isSafeInteger(row.bytes)||row.bytes<0||row.bytes>4194304)fail();if(requested&&!requested.has(goCompilerSourceFileIdentityKey(row)))continue;const cached=payloads.get(row.fileDigest);let source=cached?.source;if(!cached){if((bytes+=row.bytes)>33554432)fail();const encoded=await backend.run(['exec',session.receipt.name,'base64','/pw-go-compiler-source-files/'+row.fileDigest.slice(7)+'.go'],{signal,timeout:15000,maxBuffer:Math.ceil(row.bytes/3)*4+Math.ceil(row.bytes/54)+1024});const body=Buffer.from(encoded.replace(/\s/g,''),'base64');if(body.length!==row.bytes)fail();source=createGoSourceBytes(body);if(source.fileDigest!==row.fileDigest)fail();payloads.set(row.fileDigest,{source,bytes:row.bytes});}else if(cached.bytes!==row.bytes)fail();files.push({...row,source});}
 return {files,omitted:index.omitted};
}
