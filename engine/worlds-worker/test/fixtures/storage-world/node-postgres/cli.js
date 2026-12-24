#!/usr/bin/env node
// An order CLI: records one order and prints every order. Its database is
// reached through DATABASE_URL (read by the knexfile), which a storage world
// binds to an owned postgres migrated by this repository's knex migrations.
const knex = require('knex')(require('./knexfile'));

async function main() {
  const sku = process.argv[2] ?? 'N-1';
  await knex('orders').insert({ sku });
  for (const row of await knex('orders').select('sku', 'quantity').orderBy('id')) console.log(`${row.sku}=${row.quantity}`);
}

main().then(() => knex.destroy(), error => { console.error(error.message); process.exitCode = 2; return knex.destroy(); });
