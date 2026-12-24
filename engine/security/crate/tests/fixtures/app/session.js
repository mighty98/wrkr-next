const jwt = require('jsonwebtoken');
const crypto = require('crypto');
function login(req, res, user, token) {
  res.cookie('token', token);
  res.cookie('session', token, { httpOnly: true, secure: true, sameSite: 'lax' });
  res.cookie('theme', 'dark');
  res.cookie('XSRF-TOKEN', req.csrfToken());
  const digest = crypto.createHash('sha256').update(req.body.password).digest('hex');
  const id = crypto.createHash('sha256').update(req.body.email).digest('hex');
  const claims = jwt.decode(req.headers.authorization);
  const ok = jwt.verify(req.headers.authorization, process.env.KEY, { algorithms: ['HS256'] });
  return [digest, id, claims, ok];
}
module.exports = { login };
