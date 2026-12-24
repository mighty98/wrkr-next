import fs from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const run=promisify(execFile);
let ownIdentity;
/** PID reuse (especially PID 1 after container restart) is not a live lease.
 * Unknown identity stays unknown; it never authorizes deleting a live owner. */
export async function processOwnerIdentity(pid) {
  if(!Number.isSafeInteger(pid)||pid<1)throw new Error('Invalid process owner');
  if(pid===process.pid)return ownIdentity??=(readIdentity(pid));
  return readIdentity(pid);
}
async function readIdentity(pid){
  try{
    if(process.platform==='linux'){
      const [stat,boot]=await Promise.all([fs.readFile(`/proc/${pid}/stat`,'utf8'),fs.readFile('/proc/sys/kernel/random/boot_id','utf8')]);
      const start=stat.slice(stat.lastIndexOf(')')+2).trim().split(/\s+/)[19];
      if(!/^\d+$/.test(start??'')||!/^[a-f0-9-]{36}$/.test(boot.trim()))return null;
      return `linux:${boot.trim()}:${start}`;
    }
    if(process.platform==='win32'){
      // Windows has no /proc; the process creation instant (FILETIME, UTC)
      // distinguishes a reused PID exactly as the Linux start tick does.
      const shell=`${process.env.SystemRoot??'C:'+String.fromCharCode(92)+'Windows'}${String.fromCharCode(92)}System32${String.fromCharCode(92)}WindowsPowerShell${String.fromCharCode(92)}v1.0${String.fromCharCode(92)}powershell.exe`;
      const {stdout}=await run(shell,['-NoProfile','-NonInteractive','-Command',`(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToFileTimeUtc()`],{timeout:10000,maxBuffer:4096,windowsHide:true});
      const start=stdout.trim();
      return /^[0-9]{1,20}$/.test(start)?`win32:${start}`:null;
    }
    if(process.platform==='darwin'){
      const {stdout}=await run('/bin/ps',['-p',String(pid),'-o','lstart='],{timeout:2000,maxBuffer:4096,env:{...process.env,LC_ALL:'C'}});
      const start=stdout.trim().replace(/\s+/g,' ');
      return start&&start.length<128?`darwin:${start}`:null;
    }
  }catch{/* Missing visibility is not proof that a live PID belongs to another owner. */}
  return null;
}
