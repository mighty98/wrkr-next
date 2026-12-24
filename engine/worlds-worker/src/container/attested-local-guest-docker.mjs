import {readFileSync,statSync} from 'node:fs';

// The Firecracker guest owns both this kernel and its Docker socket. Ordinary
// and remote Docker backends must keep using the isolated capacity observer.
export function attestedLocalGuestDocker(backend){
  if(process.env.WORLDS_GUEST_NO_SWAP_ATTESTED!=='1'||backend?.context!=='default'||backend?.binary!=='docker'||process.env.DOCKER_HOST)return false;
  try{
    if(!statSync('/var/run/docker.sock').isSocket())return false;
    const swaps=readFileSync('/proc/swaps','utf8').trim().split('\n');
    return swaps.length===1&&/^Filename\s+Type\s+Size\s+Used\s+Priority$/.test(swaps[0].trim());
  }catch{return false;}
}
