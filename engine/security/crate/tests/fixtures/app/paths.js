const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const upload = multer({ dest: 'uploads/' });
const app = express();
app.post('/a', upload.single('f'), (req, res) => {
  const text = fs.readFileSync(req.file.path, 'utf8');
  res.json({ n: text.length });
});
app.post('/b', (req, res) => {
  const name = req.body.name.replace(/[^a-zA-Z0-9.-]/g, '_');
  fs.writeFileSync(path.join('uploads', name), 'x');
  res.sendStatus(201);
});
app.post('/c', (req, res) => {
  fs.writeFileSync(path.join('uploads', sanitizeFileName(req.body.name)), 'x');
  res.sendStatus(201);
});
app.post('/d', (req, res) => {
  fs.writeFileSync(path.join('uploads', req.body.name), 'x');
  res.sendStatus(201);
});
app.post('/e', (req, res) => {
  const name = req.body.name.replace(/[^a-zA-Z0-9./-]/g, '_');
  fs.writeFileSync(path.join('uploads', name), 'x');
  res.sendStatus(201);
});
app.post('/f', upload.single('f'), (req, res) => {
  fs.writeFileSync(path.join('uploads', req.file.originalname), 'x');
  res.sendStatus(201);
});
