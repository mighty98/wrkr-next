import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {buildSource} from '@thewrkr/worlds-worker/build/source-build';
const exec=promisify(execFile);
const image=`sha256:${'b'.repeat(64)}`;

async function source(t){
  const directory=await mkdtemp(join(tmpdir(),'pw-build-network-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  await exec('git',['init','-q',directory]);
  await writeFile(join(directory,'Dockerfile'),`FROM busybox@sha256:${'a'.repeat(64)}\nCOPY app.js /app.js\n`);
  await writeFile(join(directory,'app.js'),'console.log(1)\n');
  await exec('git',['-C',directory,'add','-A']);
  await exec('git',['-C',directory,'-c','user.name=t','-c','user.email=t@example.invalid','commit','-q','-m','x']);
  return {directory,revision:(await exec('git',['-C',directory,'rev-parse','HEAD'])).stdout.trim()};
}
/** The engine edge only: records the build command and loads one image. */
function engine(){
  const commands=[],tags=new Set();let loaded=false;
  return {commands,backend:{
    async run(args){
      commands.push(args);
      if(args[0]==='image'&&args[1]==='load'){loaded=true;return `Loaded image ID: ${image}`;}
      if(args[0]==='image'&&args[1]==='tag'){tags.add(args[3]);return '';}
      if(args[0]==='image'&&args[1]==='rm'){for(const reference of args.slice(2)){tags.delete(reference);if(reference===image)loaded=false;}return '';}
      return '';
    },
    async resolve(reference){if(loaded&&(reference===image||tags.has(reference)))return image;throw new Error('No such image');},
  }};
}

for(const [allowNetwork,argument,recorded] of [[true,'default','dependency-install'],[false,'none','none']])
  test(`a source build with allowNetwork=${allowNetwork} runs BuildKit with --network ${argument} and records network ${recorded}`,async t=>{
    const {directory,revision}=await source(t),{commands,backend}=engine();
    const receipt=await buildSource({context:directory,revision,dockerfile:'Dockerfile'},{backend,allowNetwork});
    const build=commands.find(args=>args[0]==='build');
    assert.equal(build[build.indexOf('--network')+1],argument);
    assert.equal(receipt.network,recorded);
    assert.equal(receipt.isolationClass,'trusted-product');
    assert.equal(receipt.image,image);
  });
