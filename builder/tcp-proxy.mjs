// Forward one published port to the app container on the internal sandbox
// network, which has no route out. Run inside the sandbox:
//   node tcp-proxy.mjs <listen-port> <target-host> <target-port>
import { createServer, connect } from 'node:net';

const [listen, host, port] = process.argv.slice(2);
createServer((client) => {
  const upstream = connect(Number(port), host);
  client.pipe(upstream).pipe(client);
  const close = () => { client.destroy(); upstream.destroy(); };
  client.on('error', close);
  upstream.on('error', close);
}).listen(Number(listen), '0.0.0.0', () => console.log(`proxy :${listen} -> ${host}:${port}`));
