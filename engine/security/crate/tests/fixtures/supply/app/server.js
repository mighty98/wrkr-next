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

// More places than one would list in a sentence: each of them counts.
exports.bye = _.template('<p>Bye</p>');
exports.paid = _.template('<p>Paid</p>');
exports.sent = _.template('<p>Sent</p>');
exports.late = _.template('<p>Late</p>');
