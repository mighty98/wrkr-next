#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { startAssuranceSpineServer } from './service/assurance-spine-server.js';

// Stateless central verifier. No source grants, Worlds connection, customer
// execution, or durable signing authority is installed in this process.
const token = process.env.RESOLVE_TOKEN;
if (!token) throw Error('Apple verifier requires RESOLVE_TOKEN.');
const port = Number(process.env.PORT ?? '8080');
const server = await startAssuranceSpineServer({
  appleVerifierOnly: true, host: '0.0.0.0', port, token,
  receiptKey: randomBytes(32), capabilities: [],
});
const address = server.address();
console.log(JSON.stringify({kind: 'resolve-apple-verifier', port: typeof address === 'object' && address ? address.port : port}));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 25_000).unref();
  });
}
