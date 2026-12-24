#!/usr/bin/env node
import {readFileSync} from 'node:fs';
import {startNetworkWorldGateway} from '@thewrkr/worlds-boundary/core/network-world-gateway';

// The worker copies the admitted gateway configuration and the host replay
// keys into this owned container before it starts. Every route re-verifies its
// model under those keys inside startNetworkWorldGateway.
const fail = message => { process.stderr.write(`worlds network world cell: ${message}\n`); process.exit(64); };
const directory = process.env.WORLDS_NETWORK_WORLD_DIRECTORY ?? '/worlds-network';
let config, keys;
try { config = JSON.parse(readFileSync(`${directory}/config.json`, 'utf8')); } catch { fail('gateway configuration is unreadable'); }
try {
  const encoded = JSON.parse(readFileSync(`${directory}/keys.json`, 'utf8'));
  keys = Object.fromEntries(Object.entries(encoded).map(([purpose, value]) => { const key = Buffer.from(value, 'base64'); if (key.toString('base64') !== value) throw new Error('invalid'); return [purpose, key]; }));
} catch { fail('host replay keys are unreadable'); }
// Stop handlers precede the gateway's ready line.
let gateway, closing = false;
const close = async () => { if (closing) return; closing = true; await gateway?.close(); process.exit(0); };
process.once('SIGTERM', close); process.once('SIGINT', close);
try { gateway = await startNetworkWorldGateway({config, keys, log: record => process.stdout.write(`${JSON.stringify(record)}\n`)}); }
catch (error) { fail(error instanceof Error ? error.message : 'gateway startup failed'); }
