const express = require('express');
const libxmljs = require('libxmljs');
const app = express();
const parserOptions = { noblanks: true, noent: true };
app.post('/import', (req, res) => {
  const doc = libxmljs.parseXmlString(req.body.xml, parserOptions);
  res.json({ items: doc.root().childNodes().length });
});
app.post('/upload', (req, res) => {
  const doc = libxmljs.parseXml(req.files.feed.data.toString('utf8'), { noent: true });
  res.json({ ok: !!doc });
});
