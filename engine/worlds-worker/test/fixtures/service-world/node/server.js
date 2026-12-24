// An Express service: env, wall clock, crypto randomness and an outside API in one route.
const express = require('express');
const {randomUUID} = require('node:crypto');
const app = express();
app.get('/quote', async (request, response) => {
  const rates = await (await fetch('https://api.rates.example.com/v1/rates')).json();
  response.json({greeting: process.env.GREETING ?? null, at: new Date().toISOString(), id: randomUUID(), quote: Math.round(100 * rates.rate)});
});
app.listen(8080, '0.0.0.0');
