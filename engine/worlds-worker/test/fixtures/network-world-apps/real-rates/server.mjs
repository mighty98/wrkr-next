// Stands for a customer's real rates provider in the calibration end-to-end
// test: HTTPS under its own CA, and only for the customer's bearer token.
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';

const token = process.env.RATES_TOKEN;
createServer({ cert: readFileSync('/tls/cert.pem'), key: readFileSync('/tls/key.pem') }, (request, response) => {
  if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}'); return; }
  if (request.method !== 'GET' || new URL(request.url, 'https://rates.invalid').pathname !== '/v1/rates') { response.writeHead(404).end(); return; }
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ base: 'EUR', quote: 'USD', rate: 1.0839 }));
}).listen(8443, '0.0.0.0', () => console.log('REAL-RATES-READY'));
