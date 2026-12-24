// A program whose outside services are each answered by a different kind of
// stand-in: a catalogue emulator (rates), a recorded HTTPS exchange
// (payments), a recorded plain-HTTP exchange (archive) and a recorded opaque
// TLS exchange (the queue).
import { connect } from 'node:tls';

const rates = await fetch('https://api.rates.example.com/v1/rates');
console.log('RATES', rates.status, await rates.text());
const pay = await fetch('https://api.pay.example.com/v1/charges', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"amount":5}' });
console.log('PAY', pay.status, await pay.text());
const archive = await fetch('http://archive.example.net:8081/v1/archive');
console.log('ARCHIVE', archive.status, await archive.text());
const queue = new URL('tls://queue.example.com:443');
const reply = await new Promise((resolve, reject) => {
  const socket = connect({ host: queue.hostname, port: Number(queue.port), servername: queue.hostname }, () => socket.write('PUBLISH charges 5\n'));
  const chunks = [];
  socket.on('data', chunk => chunks.push(chunk));
  socket.on('close', () => resolve(Buffer.concat(chunks).toString()));
  socket.on('error', reject);
});
console.log('QUEUE', JSON.stringify(reply));
