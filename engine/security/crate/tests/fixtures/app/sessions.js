const express = require('express');
const bcrypt = require('bcrypt');
const prisma = require('./db');
const router = express.Router();
router.post('/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ ok: true });
});
router.post('/logout-all', async (req, res) => {
  await prisma.session.deleteMany({ where: { userId: req.user.id } });
  res.clearCookie('sid');
  res.sendStatus(204);
});
router.post('/password', async (req, res) => {
  const passwordHash = await bcrypt.hash(req.body.newPassword, 12);
  await prisma.user.update({ where: { id: req.user.id }, data: { passwordHash } });
  res.sendStatus(204);
});
router.post('/password-safe', async (req, res) => {
  const passwordHash = await bcrypt.hash(req.body.newPassword, 12);
  await prisma.user.update({ where: { id: req.user.id }, data: { passwordHash, tokenVersion: { increment: 1 } } });
  res.sendStatus(204);
});
router.post('/register', async (req, res) => {
  const passwordHash = await bcrypt.hash(req.body.password, 12);
  await prisma.user.create({ data: { email: req.body.email, passwordHash } });
  res.sendStatus(201);
});
