const search = require('../service/search');
module.exports = (app) => app.get('/search', (req, res) => search.searchByName(req.query.q, rows => res.json(rows)));
