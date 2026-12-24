const express = require('express');
const session = require('express-session');
const jwt = require('jsonwebtoken');
const app = express();
app.use(session({ secret: 'SuperSecret', resave: false }));
app.use(session({ secret: process.env.SESSION_SECRET }));
app.post('/login', async (req, res, next) => {
  try {
    const token = jwt.sign({ id: 1 }, 'hardsecret');
    const ok = jwt.sign({ id: 1 }, process.env.JWT_KEY);
    res.json({ token, ok });
  } catch (err) {
    res.status(500).send({ error: err.message, stack: err.stack });
  }
});
app.post('/signup', async (req, res, next) => {
  try { await Promise.resolve(); } catch (e) {
    if (e.name === 'ValidationError') return res.status(400).json({ error: e.message });
    res.send(e);
    next(e);
  }
});
app.get('/x', async (req, res) => {
  try { await Promise.resolve(); } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});
app.get('/y', async (req, res) => {
  try { await Promise.resolve(); } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});
