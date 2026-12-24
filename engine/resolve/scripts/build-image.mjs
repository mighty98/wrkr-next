import {readFile,realpath} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const args=process.argv.slice(2);let worlds,tag='resolve:local';
for(let index=0;index<args.length;index+=2){if(!args[index+1])throw new Error('Expected --worlds <package directory> and optional --tag <image tag>');if(args[index]==='--worlds')worlds=args[index+1];else if(args[index]==='--tag')tag=args[index+1];else throw new Error(`Unsupported argument: ${args[index]}`);}
if(!worlds)throw new Error('Supply the matching Worlds checkout or extracted release with --worlds');
const directory=await realpath(worlds),manifest=JSON.parse(await readFile(`${directory}/package.json`,'utf8'));
const lock=JSON.parse(await readFile(new URL('../package-lock.json',import.meta.url),'utf8')),expected=lock.packages['../worlds'];
if(manifest.name!=='worlds'||!expected||manifest.version!==expected.version)throw new Error('Worlds package identity/version does not match the locked Resolve dependency');
await readFile(`${directory}/npm-shrinkwrap.json`);
const root=fileURLToPath(new URL('../',import.meta.url));
const child=spawn('docker',['buildx','build','--load','--build-context',`worlds=${directory}`,'--tag',tag,root],{stdio:'inherit'});
child.once('error',error=>{console.error(error.message);process.exitCode=1;});child.once('exit',(code,signal)=>{process.exitCode=code??(signal?1:0);});
