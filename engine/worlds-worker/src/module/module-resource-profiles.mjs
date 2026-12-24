import {createHash} from 'node:crypto';
// Protocol compatibility belongs to the owned resource, never customer modules.
const gatewayProgram = `
const http=require('node:http');
const upstream=new URL(process.env.UPSTREAM);
if(upstream.protocol!=='http:'||upstream.username||upstream.password||upstream.pathname!=='/')throw Error('Invalid owned resource endpoint');
http.createServer((req,res)=>{
 const raw=req.url;
 if(!raw.startsWith('/')||raw.startsWith('//')){res.writeHead(400).end();return;}
 const u=new URL(raw,'http://owned.invalid');
 const allowed=/^\\/(?:b(?:\\/|$)|storage\\/v1(?:\\/|$)|upload\\/storage\\/v1(?:\\/|$)|download\\/storage\\/v1(?:\\/|$))/.test(u.pathname);
 if(!allowed){res.writeHead(404).end();return;}
 const pathname=/^\\/b(?:\\/|$)/.test(u.pathname)?'/storage/v1'+u.pathname:u.pathname;
 const headers={...req.headers,host:upstream.host};delete headers.authorization;delete headers.cookie;
 const p=http.request({hostname:upstream.hostname,port:upstream.port,method:req.method,path:pathname+u.search,headers,timeout:30000},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});
 p.on('timeout',()=>p.destroy());p.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});req.on('aborted',()=>p.destroy());req.pipe(p);
}).listen(8080,'0.0.0.0');`;
const initializeProgram=({endpoint,namespace,project})=>`(async()=>{const endpoint=${JSON.stringify(endpoint)},namespace=${JSON.stringify(namespace)},project=${JSON.stringify(project)};const end=Date.now()+20000;while(true){try{const response=await fetch(endpoint+'/storage/v1/b?project='+encodeURIComponent(project),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:namespace}),signal:AbortSignal.timeout(2000)});if(response.status===200){const result=await response.json();if(result.name!==namespace)throw Error('Owned bucket identity mismatch');console.log(JSON.stringify({namespace,project,status:'created'}));return;}if(response.status!==502&&response.status!==503)throw Error('Owned bucket creation failed: '+response.status);}catch(error){if(Date.now()>=end)throw error;}if(Date.now()>=end)throw Error('Owned object store readiness deadline expired');await new Promise(resolve=>setTimeout(resolve,100));}})().catch(error=>{console.error(error.message);process.exitCode=1;});`;
const sdkProbeProgram=({configurationPath,packageName,namespace,nonce})=>`(async()=>{const {createRequire}=require('node:module'),path=require('node:path');const sdk=createRequire(path.resolve(process.cwd(),${JSON.stringify(configurationPath)}))(${JSON.stringify(packageName)});const storage=new sdk.Storage();const bucketName=${JSON.stringify(namespace)},nonce=${JSON.stringify(nonce)};const [bucket]=await storage.createBucket(bucketName);const file=bucket.file('compatibility-'+nonce);try{await file.save(nonce,{resumable:false});const [bytes]=await file.download();if(bytes.toString()!==nonce)throw Error('SDK resource read differs');await file.delete();const [exists]=await file.exists();if(exists)throw Error('SDK resource deletion differs');await bucket.delete();console.log('WORLDS_SDK_PROBE='+JSON.stringify({nonce,operations:['createBucket','nonresumableWrite','readExactBytes','delete','verifyAbsent','deleteBucket']}));}catch(error){try{await file.delete({ignoreNotFound:true});await bucket.delete();}catch{}throw error;}})().catch(error=>{console.error(error.message);process.exitCode=1;});`;
const gcsBody={capability:'object-store.gcs-json',image:'fsouza/fake-gcs-server@sha256:3730da0e31f7e5186a90ec4899dc2c336104e7599df400411392ef17e684c31f',command:Object.freeze(['-scheme','http','-port','4443','-backend','memory']),port:4443,endpointEnvironment:'STORAGE_EMULATOR_HOST',endpointPath:'',sdkEvidence:{packageName:'@google-cloud/storage'},fidelity:'emulator',uriScheme:'gs',gatewayProgram,sdkProbeVersion:1};
const environmentForNamespace=project=>({GOOGLE_CLOUD_PROJECT:project});
const gcs=Object.freeze({...gcsBody,initializeProgram,environmentForNamespace,sdkProbeProgram,digest:'sha256:'+createHash('sha256').update(JSON.stringify(gcsBody)+initializeProgram.toString()+environmentForNamespace.toString()+sdkProbeProgram.toString()).digest('hex')});
export function getModuleResourceProfile(capability){if(capability!==gcs.capability)throw Error('Unsupported owned resource capability');return gcs;}
