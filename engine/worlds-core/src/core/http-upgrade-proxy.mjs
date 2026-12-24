import http from 'node:http';
import https from 'node:https';
/** Forward only an already authorized, fixed upstream WebSocket endpoint. */
export function proxyHttpUpgrade(request,socket,head,{url,authorization,expiresAt,onClose,headers={}}){
 const target=new URL(url);if(!['http:','https:'].includes(target.protocol))throw new Error('Invalid upgrade upstream');
 const upstream=(target.protocol==='https:'?https:http).request(target,{method:'GET',headers:{...headers,host:headers.host??target.host,connection:'Upgrade',upgrade:'websocket','sec-websocket-key':request.headers['sec-websocket-key'],'sec-websocket-version':'13',...(authorization?{authorization}:{})}});
 let remote,timer,closed=false,upgraded=false;const close=(reason='owner-close')=>{if(closed)return;closed=true;clearTimeout(timer);try{onClose?.({kind:'WorldsCdpUpgradeClose',version:1,at:new Date().toISOString(),reason,upgraded});}catch{}socket.destroy();remote?.destroy();upstream.destroy();};
 timer=setTimeout(()=>close('proxy-deadline'),Math.max(1,Math.min(3600000,expiresAt-Date.now())));timer.unref();
 socket.once('error',()=>close('downstream-error'));socket.once('close',()=>close('downstream-close'));upstream.once('error',()=>close('upstream-error'));
 upstream.once('response',response=>{response.resume();close('upstream-http-response');});
 upstream.once('upgrade',(response,peer,buffer)=>{remote=peer;upgraded=true;peer.once('error',()=>close('upstream-peer-error'));peer.once('close',()=>close('upstream-peer-close'));socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(response.headers).filter(([key])=>['upgrade','connection','sec-websocket-accept','sec-websocket-protocol','sec-websocket-extensions'].includes(key)).map(([key,value])=>`${key}: ${value}`).join('\r\n')}\r\n\r\n`);if(buffer.length)socket.write(buffer);if(head.length)peer.write(head);socket.pipe(peer);peer.pipe(socket);});
 upstream.end();return close;
}
