const express = require('express');
const libxmljs = require('libxmljs');
const app = express();
app.post('/import', (req, res) => {
  // entities stay off: noent is false by default
  const doc = libxmljs.parseXmlString(req.body.xml, { noblanks: true });
  res.json({ items: doc.root().childNodes().length });
});
