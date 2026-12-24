// A Node HTTP service whose /quote route depends on an external rates API.
import { createServer } from 'node:http';
createServer(async (request, response) => {
  if (request.url !== '/quote') { response.writeHead(404).end(); return; }
  try {
    const rates = await (await fetch('https://api.rates.example.com/v1/rates')).json();
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ quote: Math.round(100 * rates.rate), currency: rates.quote }));
  } catch (error) {
    response.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error.cause?.code ?? error.message) }));
  }
}).listen(8080, '0.0.0.0');
