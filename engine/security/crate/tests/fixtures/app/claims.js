const express = require('express');
const db = require('./db');
const app = express();
app.post('/admin/purge', async (req, res) => {
  if (req.body.role === 'admin') { await db.purge(); }
  if (req.headers['x-account-type'] !== 'vendor_owner') return res.sendStatus(403);
  if (req.user.role === 'admin') { await db.purge(); }
  const me = await db.user.findUnique({ where: { id: req.user.id } });
  if (me.role === 'admin') { await db.purge(); }
  if (req.body.status === 'closed') { await db.close(); }
  res.sendStatus(204);
});
