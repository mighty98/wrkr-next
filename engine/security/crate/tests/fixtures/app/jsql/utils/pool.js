const mysql = require('mysql');
const pool = mysql.createPool({});
const executeQuery = (query) => new Promise((resolve, reject) => pool.query(query, (e, r) => e ? reject(e) : resolve(r)));
module.exports = { executeQuery };
