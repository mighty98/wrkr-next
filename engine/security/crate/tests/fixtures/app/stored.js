const express = require('express');
const fs = require('fs');
const { randomUUID } = require('crypto');
const prisma = require('./db');
const app = express();
app.post('/webhooks', async (req, res) => {
  const hook = await prisma.webhook.create({ data: { url: req.body.url, name: req.body.name } });
  res.json(hook);
});
app.post('/webhooks/:id/ping', async (req, res) => {
  const hook = await prisma.webhook.findUnique({ where: { id: req.params.id } });
  await fetch(hook.url);
  res.sendStatus(204);
});
app.post('/files', async (req, res) => {
  const doc = await prisma.document.create({ data: { title: req.body.title, storedName: randomUUID() } });
  res.json(doc);
});
app.get('/files/:id', async (req, res) => {
  const doc = await prisma.document.findUnique({ where: { id: req.params.id } });
  res.send(fs.readFileSync('/srv/files/' + doc.storedName));
});
