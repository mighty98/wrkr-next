var router = require('express').Router();
var db_products = require("../model/products");
router.get('/products/detail', function (req, res) {
    db_products.getProduct(req.query.id).then(function (p) { res.json(p); });
});
router.get('/direct', function (req, res) {
    var pgp = require('pg-promise')(), db = pgp(process.env.DB);
    db.many("SELECT * FROM t WHERE n = '" + req.query.n + "'").then(r => res.json(r));
});
module.exports = router;
