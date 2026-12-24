exports.up = knex => knex.schema.createTable('orders', table => {
  table.increments('id');
  table.string('sku', 40).notNullable();
  table.integer('quantity').notNullable().defaultTo(1);
});
exports.down = knex => knex.schema.dropTable('orders');
