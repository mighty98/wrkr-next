const express = require('express');
const fs = require('fs');
const multer = require('multer');
const app = express();
const storage = multer.diskStorage({ destination: 'uploads/', filename: (req, file, cb) => cb(null, file.originalname) });
app.post('/copies', (req, res) => {
  const copies = parseInt(req.query.copies, 10);
  for (let i = 0; i < copies; i++) { res.write('x'); }
  const pad = ' '.repeat(Number(req.query.width));
  const capped = Math.min(parseInt(req.query.n, 10), 100);
  for (let i = 0; i < capped; i++) { res.write('y'); }
  res.end(pad);
});
app.post('/avatar', async (req, res) => {
  fs.writeFileSync('uploads/' + Date.now(), req.files.avatar.data);
  res.sendStatus(201);
});
app.post('/logo', async (req, res) => {
  const f = req.files.logo;
  if (!['image/png', 'image/jpeg'].includes(f.mimetype)) return res.sendStatus(415);
  fs.writeFileSync('uploads/' + Date.now(), f.data);
  res.sendStatus(201);
});
app.post('/note', async (req, res) => {
  fs.writeFileSync('notes.txt', String(req.body.count));
  res.sendStatus(201);
});
