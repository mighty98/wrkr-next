import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, host: process.env.DB_HOSTNAME });

export async function insertOrder(itemId: string, quantity: number) {
  const r = await pool.query('INSERT INTO orders (item_id, quantity) VALUES ($1, $2) RETURNING id', [itemId, quantity]);
  return r.rows[0].id;
}

export async function findOrder(id: string) {
  const r = await pool.query('SELECT id, amount FROM orders WHERE id = $1', [id]);
  return r.rows[0];
}
