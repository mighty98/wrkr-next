const express = require('express');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const app = express();

// VULN sql-injection
app.get('/user', (req, res) => {
  const id = req.query.id;
  db.query("SELECT * FROM users WHERE id = '" + id + "'", (err, rows) => res.json(rows));
});

// SAFE: parameterized
app.get('/user2', (req, res) => {
  db.query('SELECT * FROM users WHERE id = ?', [req.query.id], (e, r) => res.json(r));
});

// VULN command-injection
app.post('/ping', (req, res) => {
  const host = req.body.host;
  exec(`ping -c 1 ${host}`, (e, out) => res.send(escapeHtml(out)));
});

// SAFE: number
app.post('/ping2', (req, res) => {
  const n = parseInt(req.body.count, 10);
  exec('ping -c ' + n + ' localhost', () => res.end());
});

// VULN path-traversal
app.get('/file', (req, res) => {
  const p = path.join(__dirname, 'files', req.query.name);
  fs.readFile(p, (e, d) => res.end(d));
});

// SAFE: basename
app.get('/file2', (req, res) => {
  const p = path.join(__dirname, 'files', path.basename(req.query.name));
  fs.readFile(p, (e, d) => res.end(d));
});

// VULN xss
app.get('/hello', (req, res) => {
  res.send('<h1>Hello ' + req.query.name + '</h1>');
});

// SAFE: json
app.get('/hello2', (req, res) => {
  res.send({ name: req.query.name });
});

// VULN code-injection
app.post('/calc', (req, res) => {
  res.end(String(eval(req.body.expr)));
});

// VULN open-redirect
app.get('/go', (req, res) => res.redirect(req.query.next));

// SAFE: constant overwrite
app.get('/c', (req, res) => {
  let q = req.query.q;
  q = 'fixed';
  db.query('SELECT * FROM t WHERE x = ' + q);
});

function escapeHtml(s) { return String(s).replace(/</g, '&lt;'); }
module.exports = app;
