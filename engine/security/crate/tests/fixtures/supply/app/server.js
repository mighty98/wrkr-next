const express = require('express');
const _ = require('lodash');
const parseArgs = require('minimist');
const { v4: uuid } = require('uuid');

const opts = parseArgs(process.argv.slice(2));
const app = express();

app.get('/greet', (req, res) => {
  const page = _.template('<p>Hello <%= name %></p>');
  res.send(page({ name: req.query.name, id: uuid(), port: opts.port }));
});

module.exports = app;
