const express = require('express');
const logger = require('./logger');
const app = express();
app.get('/search', (req, res) => {
  const q = req.query.q;
  console.log(`search: ${q}`);
  logger.info({ q }, 'search');
  logger.info(`search: ${q.replace(/[\r\n]/g, ' ')}`);
  logger.info('search ' + JSON.stringify(q));
  console.log('login', req.body.password);
  console.log('payload', JSON.stringify(req.body));
  console.log('tokens used', usage.tokenCount);
  logger.warn('Invalid password for user');
  res.send('ok');
});
