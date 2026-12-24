const express = require('express');
const session = require('express-session');
const app = express();

app.use(session({ secret: process.env.SESSION_SECRET, resave: false, saveUninitialized: false }));
app.use(session({ secret: process.env.SESSION_SECRET, cookie: { httpOnly: true, secure: true } }));

app.post('/login', (req, res) => {
  const token = req.app.locals.issue(req.body.user);
  res.setHeader('Set-Cookie', `auth_token=${token}; Path=/; HttpOnly`);
  res.setHeader('Set-Cookie', `auth_token=${token}; Path=/; HttpOnly; Secure`);
  res.end();
});
