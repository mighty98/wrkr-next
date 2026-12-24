import {assuranceDigest} from './assurance-json.mjs';

/** One owner-approved request to the owned gateway of a committed Dockerfile
 * service. A response witnesses the HTTP boundary, not a source route/read. */
export function admitOwnerContainerHttp(value) {
  const plain=item=>item!==null&&typeof item==='object'&&!Array.isArray(item);
  if(!plain(value)||Object.keys(value).sort().join()!=='bodyBase64,headers,kind,method,path,port,version'
    ||value.kind!=='OwnerContainerHttp'||value.version!==1||!Number.isSafeInteger(value.port)||value.port<1||value.port>65535
    ||!['GET','POST','PUT','PATCH','DELETE'].includes(value.method)
    ||typeof value.path!=='string'||!value.path.startsWith('/')||value.path.startsWith('//')||value.path.length>2048||/[#\\\r\n\0]/u.test(value.path)
    ||new URL(value.path,'http://worlds.invalid').origin!=='http://worlds.invalid'
    ||new URL(value.path,'http://worlds.invalid').pathname+new URL(value.path,'http://worlds.invalid').search!==value.path
    ||!plain(value.headers)||Object.keys(value.headers).length>16
    ||Object.entries(value.headers).some(([name,content])=>!/^[a-z0-9-]{1,64}$/iu.test(name)||/^(?:authorization|baggage|connection|content-length|cookie|expect|host|keep-alive|te|trailer|traceparent|tracestate|transfer-encoding|upgrade|x-real-ip)$/iu.test(name)||/^(?:proxy-|sec-|x-forwarded-)/iu.test(name)||typeof content!=='string'||content.length>4096||/[\r\n\0]/u.test(content))
    ||value.bodyBase64!==null&&(typeof value.bodyBase64!=='string'||value.bodyBase64.length>87384||Buffer.from(value.bodyBase64,'base64').length>65536||Buffer.from(value.bodyBase64,'base64').toString('base64')!==value.bodyBase64)
    ||value.method==='GET'&&value.bodyBase64!==null||Buffer.byteLength(JSON.stringify(value))>96*1024)
    throw new Error('Owner HTTP request must be an exact bounded request to an owned listener.');
  return Object.freeze(structuredClone(value));
}

export function ownerContainerHttpRequestDigest(value){return assuranceDigest(admitOwnerContainerHttp(value));}
