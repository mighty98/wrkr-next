const express = require('express');
const _ = require('lodash');
const { z } = require('zod');
const prisma = require('./db');
const app = express();
const Profile = z.object({ name: z.string() });
app.put('/me', async (req, res) => {
  await prisma.user.update({ where: { id: req.user.id }, data: { ...req.body } });
  await prisma.user.update({ where: { id: req.user.id }, data: req.body });
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  Object.assign(user, req.body);
  await prisma.user.update({ where: { id: req.user.id }, data: _.pick(req.body, ['name']) });
  await prisma.user.update({ where: { id: req.user.id }, data: Profile.parse(req.body) });
  await prisma.user.update({ where: { id: req.user.id }, data: { name: req.body.name } });
  const updates = { name: req.body.name };
  await prisma.user.update({ where: { id: req.user.id }, data: updates });
  res.json(Object.assign({}, { ok: true }, req.body));
});
