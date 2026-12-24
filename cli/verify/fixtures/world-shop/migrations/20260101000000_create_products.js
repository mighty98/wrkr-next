exports.up = knex => knex.schema.createTable('products', table => {
  table.string('sku', 20).primary();
  table.string('name', 80).notNullable();
  table.integer('price_cents').notNullable();
});
exports.down = knex => knex.schema.dropTable('products');
