import pg from 'pg';

const db = new pg.Pool();

export async function findVoucher(req, res) {
  const code = req.query.voucher;
  const found = await db.query('SELECT * FROM vouchers WHERE code = $1', [code]);
  res.json(found.rows);
}
