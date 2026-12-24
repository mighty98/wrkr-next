const sqlite3 = require('sqlite3').verbose();
const db = new sqlite3.Database('./db/vulny.db');
const searchByName = function (searchText, cb) {
  db.all("select id from item where name like '%" + searchText + "%'", [], function (err, rows) { cb(rows); });
};
module.exports = { searchByName };
