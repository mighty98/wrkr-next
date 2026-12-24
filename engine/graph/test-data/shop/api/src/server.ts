import express from 'express';
import { insertOrder, findOrder } from './store.js';
import { announce } from './events.js';

const app = express();

app.post('/api/orders', async (req, res) => {
  const { itemId, quantity } = req.body;
  const id = await insertOrder(itemId, quantity);
  await announce(id);
  res.json({ id });
});

app.get('/api/orders/:id', async (req, res) => {
  const order = await findOrder(req.params.id);
  res.json({ id: order.id, amount: order.amount });
});

app.listen(Number(process.env.PORT ?? 3000));
