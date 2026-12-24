import express from 'express';
const app = express();

app.get('/banner', (req, res) => {
  const referral = req.cookies?.ref ?? '';
  res.type('html').send(`<div class="banner">Referred by ${referral}</div>`);
});
app.get('/widget', (req, res) => {
  const label = String(req.header('x-label') ?? '');
  res.status(200).set('Content-Type', 'text/html').send(`<script>window.label = "${label}";</script>`);
});
app.post('/tasks', (req, res) => res.status(201).send({ title: req.body.title }));
app.get('/data', (req, res) => res.type('json').send(JSON.stringify({ q: req.query.q })));
