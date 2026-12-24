// A visits service: env, wall clock, crypto randomness and a cache reached
// through REDIS_URL, which a storage world binds to an owned, seeded redis,
// whose own clock it reports too.
const http = require('node:http');
const {randomUUID} = require('node:crypto');
const {createClient} = require('redis');

const client = createClient({url: process.env.REDIS_URL});
client.connect().then(() => {
  http.createServer(async (request, response) => {
    if (request.url !== '/visit') { response.writeHead(404).end(); return; }
    const visits = await client.incr('visits');
    // The cache's own clock: redis TIME, which the world cuts with the request's instant.
    const [seconds] = await client.sendCommand(['TIME']);
    response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({greeting: process.env.GREETING ?? null, cached: await client.get('greeting'), visits, at: new Date().toISOString(), cacheAt: new Date(Number(seconds) * 1000).toISOString(), id: randomUUID()}));
  }).listen(8080, '0.0.0.0');
});
