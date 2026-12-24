import express from 'express';
import fs from 'fs';
import { prisma } from './db';

const ALLOWED = ['name', 'phone'] as const;
const app = express();
app.post('/prefs', async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: 1 } });
  Object.assign(user, JSON.parse(req.cookies.prefs));
  await prisma.user.update({ where: { id: 1 }, data: { ...JSON.parse(String(req.query.preset)) } });
  const draft = JSON.parse(Buffer.from(req.params.blob, 'base64url').toString('utf8'));
  await prisma.user.update({ where: { id: 1 }, data: draft });
  const patch: Record<string, unknown> = {};
  for (const k in req.body) patch[k] = req.body[k];
  await prisma.user.update({ where: { id: 1 }, data: patch });
  const picked: Record<string, unknown> = {};
  for (const k of ALLOWED) picked[k] = req.body[k];
  await prisma.user.update({ where: { id: 1 }, data: picked });
  const defaults = JSON.parse(fs.readFileSync('defaults.json', 'utf8'));
  await prisma.user.update({ where: { id: 1 }, data: defaults });
  await prisma.user.update({ where: { id: 1 }, data: { theme: JSON.parse(req.cookies.prefs).theme } });
  res.sendStatus(204);
});
export async function action({ request }: { request: Request }) {
  const form = Object.fromEntries(await request.formData());
  await prisma.user.update({ where: { id: 1 }, data: { ...form } });
}
