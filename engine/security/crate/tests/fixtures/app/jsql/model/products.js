var pgp = require('pg-promise')(), db = pgp(process.env.DB);
function getProduct(product_id) {
    var q = "SELECT * FROM products WHERE id = '" + product_id + "';";
    return db.one(q);
}
module.exports = { getProduct: getProduct };
