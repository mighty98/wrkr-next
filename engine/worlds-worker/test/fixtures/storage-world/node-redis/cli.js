#!/usr/bin/env node
// A visits CLI: reads a greeting, counts a visit and appends to a recent list
// in the cache reached through REDIS_URL, which a storage world binds to an
// owned redis seeded with synthetic keys.
const { createClient } = require('redis');

async function main() {
  const client = createClient({ url: process.env.REDIS_URL });
  await client.connect();
  try {
    console.log(`greeting=${await client.get('greeting')}`);
    console.log(`visits=${await client.incr('visits')}`);
    await client.rPush('recent', 'c');
    console.log(`recent=${(await client.lRange('recent', 0, -1)).join(',')}`);
  } finally { await client.quit(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 2; });
