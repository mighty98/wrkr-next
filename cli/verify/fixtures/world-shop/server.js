// A price service: products live in postgres (DATABASE_URL, knex migrations); prices are shown in euros at the
// rate an outside API gives.
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const knex = require('knex')(require('./knexfile'));
const { toEuros } = require('./money');

async function rate() {
  const answer = await fetch('https://api.rates.example.com/v1/rates');
  if (!answer.ok) throw new Error(`the rates API answered ${answer.status}`);
  return (await answer.json()).rate;
}

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://shop.local');
    if (url.pathname === '/products') {
      const [rows, today] = await Promise.all([knex('products').select('sku', 'name', 'price_cents').orderBy('sku'), rate()]);
      return send(response, 200, { at: new Date().toISOString(), products: rows.map(row => ({ sku: row.sku, name: row.name, eur: toEuros(row.price_cents, today) })) });
    }
    const product = /^\/products\/([A-Za-z0-9-]+)$/.exec(url.pathname);
    if (product) {
      const row = await knex('products').where({ sku: product[1] }).first();
      if (!row) return send(response, 404, { error: 'No such product.' });
      return send(response, 200, { sku: row.sku, name: row.name, eur: toEuros(row.price_cents, await rate()), quote: randomUUID(), at: new Date().toISOString() });
    }
    send(response, 404, { error: 'Not found.' });
  } catch (error) {
    send(response, 500, { error: error.message });
  }
}).listen(8080, '0.0.0.0');
