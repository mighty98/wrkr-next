#!/usr/bin/env node
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {startOpaqueTlsReplayGateway} from '@thewrkr/worlds-boundary/core/opaque-tls-replay';
const fail = message => { process.stderr.write(`worlds opaque TLS replay cell: ${message}\n`); process.exit(64); };
const checkpointRaw=process.env.WORLDS_OPAQUE_REPLAY_CHECKPOINT,checkpointPath=process.env.WORLDS_OPAQUE_REPLAY_CHECKPOINT_FILE,certificatePath=process.env.WORLDS_OPAQUE_TLS_CERTIFICATE_FILE,keyPath=process.env.WORLDS_OPAQUE_TLS_PRIVATE_KEY_FILE,certificateBase64=process.env.WORLDS_OPAQUE_TLS_CERTIFICATE_BASE64,privateKeyBase64=process.env.WORLDS_OPAQUE_TLS_PRIVATE_KEY_BASE64,caBase64=process.env.WORLDS_OPAQUE_TLS_CA_BASE64,caOutputPath=process.env.WORLDS_OPAQUE_CA_OUTPUT_FILE,port=Number(process.env.WORLDS_OPAQUE_TLS_PORT??'443');
// The host opaque replay admission key re-verifies the checkpoint HMAC here, so
// a checkpoint that reaches this cell without the host's seal never serves.
const replayKeyBase64=process.env.WORLDS_OPAQUE_REPLAY_KEY_BASE64;
if((!checkpointRaw&&!checkpointPath)||(checkpointRaw&&checkpointPath)||(!!certificatePath===!!certificateBase64)||(!!keyPath===!!privateKeyBase64)||!certificatePath!==!keyPath||!Number.isInteger(port)||port<1||port>65535||typeof replayKeyBase64!=='string'||!replayKeyBase64)fail('one checkpoint source, one TLS certificate/key source, the host replay key, and valid port are required');
const key=Buffer.from(replayKeyBase64,'base64');if(key.toString('base64')!==replayKeyBase64)fail('host replay key base64 is invalid');
let checkpoint,tls,caPem;try{checkpoint=JSON.parse(checkpointPath?readFileSync(checkpointPath,'utf8'):checkpointRaw);tls={certificatePem:certificateBase64?Buffer.from(certificateBase64,'base64').toString('utf8'):readFileSync(certificatePath,'utf8'),privateKeyPem:privateKeyBase64?Buffer.from(privateKeyBase64,'base64').toString('utf8'):readFileSync(keyPath,'utf8')};caPem=caBase64?Buffer.from(caBase64,'base64').toString('utf8'):tls.certificatePem;if((certificateBase64&&Buffer.from(tls.certificatePem,'utf8').toString('base64')!==certificateBase64)||(privateKeyBase64&&Buffer.from(tls.privateKeyPem,'utf8').toString('base64')!==privateKeyBase64)||(caBase64&&Buffer.from(caPem,'utf8').toString('base64')!==caBase64))throw new Error('invalid TLS base64');}catch{fail('checkpoint or TLS material is unreadable');}
if(caOutputPath)try{mkdirSync(dirname(caOutputPath),{recursive:true,mode:0o700});writeFileSync(caOutputPath,caPem,{encoding:'utf8',mode:0o644});}catch{fail('CA output path is unwritable');}
let gateway;try{gateway=await startOpaqueTlsReplayGateway({checkpoint,tls,host:'0.0.0.0',port,key});}catch(error){fail(error instanceof Error?error.message:'gateway startup failed');}
let closing=false;const close=async()=>{if(closing)return;closing=true;await gateway.close();process.exit(0)};process.once('SIGTERM',close);process.once('SIGINT',close);
process.stdout.write(JSON.stringify({kind:'WorldsOpaqueTlsReplayCell',version:1,status:'ready',authority:gateway.authority,port:gateway.port,checkpointDigest:checkpoint.digest})+'\n');
