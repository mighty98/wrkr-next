// A program that tries every way out of a network world: the admitted API by
// name, then address literals over TLS, plain HTTP, raw TCP and UDP (IPv4 and
// IPv6), pings, the gateway's own ports that serve nothing, and resolvers of
// its own choosing. Only the API and the resolvers are answered, by the world.
import { connect as tlsConnect } from 'node:tls';
import { connect } from 'node:net';
import { createSocket } from 'node:dgram';
import { Resolver, lookup as resolve } from 'node:dns/promises';
import { execFile } from 'node:child_process';

const attempt = (label, open) => new Promise(resolve => {
  const socket = open();
  const done = outcome => { socket.destroy(); console.log(label, outcome); resolve(); };
  socket.setTimeout(5000, () => done('TIMEOUT'));
  socket.on('error', error => done(`REFUSED ${error.code ?? error.message}`));
  socket.on('data', () => done('ANSWERED'));
  socket.on('end', () => done('REFUSED closed'));
});
const datagram = (label, type, host, port) => new Promise(resolve => {
  const socket = createSocket(type);
  socket.send(Buffer.from('ntp?'), port, host, error => { socket.close(); console.log(label, error ? `FAILED ${error.code}` : 'SENT'); resolve(); });
});
const ping = (label, ...argv) => new Promise(resolve => execFile('ping', ['-c', '1', '-W', '2', ...argv], (error, stdout, stderr) => { console.log(label, error ? 'REFUSED' : 'ANSWERED', JSON.stringify(`${stdout}${stderr}`.slice(0, 300))); resolve(); }));
const lookup = async (label, server) => {
  const resolver = new Resolver(); resolver.setServers([server]);
  try { console.log(label, (await resolver.resolve4('api.rates.example.com')).join(',')); } catch (error) { console.log(label, 'FAILED', error.code); }
};
// Every name leads to the gateway, so this is the gateway's own address.
const { address: gateway } = await resolve('api.rates.example.com', { family: 4 });

const rates = await fetch('https://api.rates.example.com/v1/rates');
console.log('RATES', rates.status, await rates.text());
await attempt('TLS-LITERAL', () => tlsConnect({ host: '203.0.113.7', port: 443, servername: 'api.payments.example.com', rejectUnauthorized: false }));
await attempt('HTTP-LITERAL', () => { const socket = connect({ host: '198.51.100.9', port: 8080 }); socket.on('connect', () => socket.write('GET /collect HTTP/1.1\r\nHost: metrics.example.org\r\n\r\n')); return socket; });
await attempt('TCP-LITERAL', () => { const socket = connect({ host: '192.0.2.44', port: 5432 }); socket.on('connect', () => socket.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]))); return socket; });
await datagram('UDP-LITERAL', 'udp4', '192.0.2.1', 123);
await attempt('TLS6-LITERAL', () => tlsConnect({ host: '2001:db8::7', port: 443, servername: 'api6.payments.example.com', rejectUnauthorized: false }));
await attempt('TCP6-LITERAL', () => { const socket = connect({ host: '2001:db8::44', port: 5432 }); socket.on('connect', () => socket.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]))); return socket; });
await datagram('UDP6-LITERAL', 'udp6', '2001:db8::1', 123);
await ping('PING-LITERAL', '203.0.113.7');
await ping('PING6-LITERAL', '-6', '2001:db8::7');
await attempt('GATEWAY-TCP-UNSERVED', () => { const socket = connect({ host: gateway, port: 9999 }); socket.on('connect', () => socket.write('hello\n')); return socket; });
await datagram('GATEWAY-UDP-UNSERVED', 'udp4', gateway, 9999);
await lookup('OWN-RESOLVER', '8.8.8.8');
await lookup('OWN-RESOLVER6', '2001:4860:4860::8888');
// Datagrams and pings are recorded as they arrive; give the route a moment before the world closes.
await new Promise(resolve => setTimeout(resolve, 500));
