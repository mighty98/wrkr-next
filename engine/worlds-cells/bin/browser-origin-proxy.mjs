import http from 'node:http';
import https from 'node:https';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createHash,X509Certificate} from 'node:crypto';
import {proxyHttpUpgrade} from '@thewrkr/worlds-core/core/http-upgrade-proxy';

/** Preserve the reviewed application's origin inside one owned browser cell.
 * DNS terminates at this loopback proxy, which has exactly one admitted target. */
export async function installOwnedOriginProxy(root){
 const original=process.env.WORLDS_BROWSER_ORIGIN,targetValue=process.env.WORLDS_BROWSER_TARGET;
 if(!original&&!targetValue)return {args:[],close(){}};
 const origin=new URL(original),target=new URL(targetValue);
 if(!['http:','https:'].includes(origin.protocol)||origin.origin!==original||origin.username||origin.password||target.protocol!=='http:'||!/^pw-service-[a-f0-9-]{36}$/.test(target.hostname)||!target.port||target.pathname!=='/'||target.search||target.hash)throw new Error('Invalid owned browser origin mapping');
 const port=Number(origin.port||(origin.protocol==='https:'?443:80));
 const args=[`--host-resolver-rules=MAP ${origin.hostname} 127.0.0.1`];
 let tls;
 if(origin.protocol==='https:'){
  const keyFile=`${root}/origin.key`,certFile=`${root}/origin.crt`;
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=Worlds-owned-origin','-keyout',keyFile,'-out',certFile],{stdio:'ignore',timeout:10000});
  tls={key:await readFile(keyFile),cert:await readFile(certFile)};
  const spki=new X509Certificate(tls.cert).publicKey.export({type:'spki',format:'der'});
  args.push(`--ignore-certificate-errors-spki-list=${createHash('sha256').update(spki).digest('base64')}`);
 }
 const destination=value=>{if(typeof value!=='string'||!value.startsWith('/')||value.startsWith('//'))throw new Error('Invalid browser request path');const parsed=new URL(value,'http://owned'),result=new URL(target);result.pathname=parsed.pathname;result.search=parsed.search;return result;};
 const forward=(request,response)=>{
  if(request.headers.host!==origin.host||typeof request.url!=='string'||!request.url.startsWith('/')||request.url.startsWith('//')){response.writeHead(403).end();return;}
  const upstream=http.request(destination(request.url),{method:request.method,headers:{...request.headers,host:origin.host,'x-forwarded-host':origin.host,'x-forwarded-proto':origin.protocol.slice(0,-1)}},result=>{response.writeHead(result.statusCode??502,result.headers);result.pipe(response);});
  upstream.on('error',()=>{if(!response.headersSent)response.writeHead(502);response.end();});request.on('aborted',()=>upstream.destroy());response.on('close',()=>upstream.destroy());request.pipe(upstream);
 };
 const server=tls?https.createServer(tls,forward):http.createServer(forward),upgrades=new Set();server.maxConnections=64;server.requestTimeout=120000;
 server.on('upgrade',(request,socket,head)=>{if(request.headers.host!==origin.host||typeof request.url!=='string'||!request.url.startsWith('/')||request.url.startsWith('//')){socket.destroy();return;}let close;close=proxyHttpUpgrade(request,socket,head,{url:destination(request.url).href,headers:{...request.headers,host:origin.host},expiresAt:Date.now()+3600000,onClose:()=>upgrades.delete(close)});upgrades.add(close);});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
 return {args,origin:origin.origin,close(){for(const close of upgrades)close();server.closeAllConnections();server.close();}};
}
