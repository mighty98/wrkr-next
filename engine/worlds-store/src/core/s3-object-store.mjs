import { createHash, createHmac } from 'node:crypto';
import { canonicalJson, objectDigest } from '@thewrkr/worlds-store/core/object-store';

const hmac=(key,value)=>createHmac('sha256',key).update(value).digest();
const hex=value=>createHash('sha256').update(value).digest('hex');
const stamp=date=>date.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
const day=date=>stamp(date).slice(0,8);
const valid=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/.test(value);

/** Minimal S3-compatible immutable object store. It supports Cloudflare R2 and
 * self-hosted MinIO without an SDK or provider-specific pack identity. */
export class S3ObjectStore {
  constructor({ endpoint, bucket, accessKeyId, secretAccessKey, region='auto', prefix='worlds/v1', allowInsecure=false, fetchImpl=fetch, clock=()=>new Date() }={}) {
    if(!/^(https:|http:)\/\//.test(endpoint??'')||(!allowInsecure&&!/^https:\/\//.test(endpoint))||!/^[a-z0-9][a-z0-9.-]{1,62}[a-z0-9]$/.test(bucket??'')||!accessKeyId||!secretAccessKey||!/^[a-z0-9][a-z0-9/_-]{0,127}$/.test(prefix)) throw new Error('S3 object store needs an HTTPS endpoint, bucket, credentials, and safe prefix');
    this.endpoint=new URL(endpoint.endsWith('/')?endpoint:`${endpoint}/`);this.bucket=bucket;this.accessKeyId=accessKeyId;this.secretAccessKey=secretAccessKey;this.region=region;this.prefix=prefix.replace(/\/$/,'');this.fetch=fetchImpl;this.clock=clock;
  }
  key(kind,digest){if(!/^[a-z][a-z0-9-]{0,63}$/.test(kind)||!valid(digest))throw new Error('Invalid object locator');const id=digest.slice(7);return `${this.prefix}/${kind}/${id.slice(0,2)}/${id}.json`;}
  async request(method,key,body){const date=this.clock(),amz=stamp(date),scope=`${day(date)}/${this.region}/s3/aws4_request`,payload=hex(body??''),host=this.endpoint.host,path=`/${this.bucket}/${key}`.replace(/\/+/g,'/');const headers={'host':host,'x-amz-content-sha256':payload,'x-amz-date':amz};const signed=Object.keys(headers).sort(),canonicalHeaders=signed.map(name=>`${name}:${headers[name]}\n`).join(''),canonical=[method,path,'',canonicalHeaders,signed.join(';'),payload].join('\n'),string=`AWS4-HMAC-SHA256\n${amz}\n${scope}\n${hex(canonical)}`;const kDate=hmac(`AWS4${this.secretAccessKey}`,day(date)),kRegion=hmac(kDate,this.region),kService=hmac(kRegion,'s3'),signature=createHmac('sha256',hmac(kService,'aws4_request')).update(string).digest('hex');headers.authorization=`AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}`;const response=await this.fetch(new URL(path,this.endpoint),{method,headers,body:body===undefined?undefined:body});return response;}
  async put(kind,value){const body=Buffer.from(canonicalJson(value)),digest=objectDigest(body),key=this.key(kind,digest);let response=await this.request('HEAD',key);if(response.status===200)return{kind,digest,bytes:body.length,reused:true};if(response.status!==404)throw new Error(`Object-store HEAD failed: ${response.status}`);response=await this.request('PUT',key,body);if(!response.ok)throw new Error(`Object-store PUT failed: ${response.status}`);return{kind,digest,bytes:body.length,reused:false};}
  async get(kind,digest){const response=await this.request('GET',this.key(kind,digest));if(!response.ok)throw new Error(`Object-store GET failed: ${response.status}`);const body=Buffer.from(await response.arrayBuffer());if(objectDigest(body)!==digest)throw new Error('Object-store integrity failure');return JSON.parse(body);}
  async has(kind,digest){const response=await this.request('HEAD',this.key(kind,digest));if(response.status===404)return false;if(!response.ok)throw new Error(`Object-store HEAD failed: ${response.status}`);return true;}
}
export function objectStoreFromEnvironment(environment=process.env){if((environment.WORLDS_OBJECT_STORE??'local')==='local')return null;if(environment.WORLDS_OBJECT_STORE!=='s3')throw new Error('WORLDS_OBJECT_STORE must be local or s3');return new S3ObjectStore({endpoint:environment.WORLDS_S3_ENDPOINT,bucket:environment.WORLDS_S3_BUCKET,accessKeyId:environment.WORLDS_S3_ACCESS_KEY_ID,secretAccessKey:environment.WORLDS_S3_SECRET_ACCESS_KEY,region:environment.WORLDS_S3_REGION??'auto',prefix:environment.WORLDS_S3_PREFIX??'worlds/v1',allowInsecure:environment.WORLDS_ALLOW_INSECURE_OBJECT_STORE==='1'});}
