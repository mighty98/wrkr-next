const books = [];

export function writeDown(req, res) {
  const { sum } = req.body;
  books.push(sum);
  res.json({ written: books.length });
}
