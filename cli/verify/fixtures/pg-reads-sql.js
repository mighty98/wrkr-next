// A stand-in for Postgres that knows one table and one question, `SELECT * FROM vouchers WHERE code = ...`, and reads it
// as a database does: a value given apart is only ever a value, one written into the text can end and go on as SQL.
const vouchers = [{ code: 'MUG10', off: 10 }, { code: 'STAFF-ONLY', off: 100 }];

function where(text, values) {
  const words = text.replace(/--.*/, '').match(/'(?:[^']|'')*'|\$\d+|=|\w+|\S/g) ?? [], end = () => { throw new Error('syntax error in SQL'); };
  const value = (row) => { const w = words.shift() ?? end(); return w[0] === '$' ? values[w.slice(1) - 1] : /^'.*'$/.test(w) ? w.slice(1, -1).replaceAll("''", "'") : /^\w+$/.test(w) ? (w in row ? row[w] : w) : end(); };
  return (row) => {
    let yes = false;
    do { const a = value(row); if (words.shift() !== '=') end(); const same = a === value(row); yes ||= same; } while (/^or$/i.test(words[0] ?? '') && words.shift());
    return words.length ? end() : yes;
  };
}

class Pool {
  async query(text, values = []) {
    const asked = /^SELECT \* FROM vouchers WHERE (.*)$/i.exec(text)?.[1] ?? '';
    return { rows: vouchers.filter((row) => where(asked, values)(row)) };
  }
}
export default { Pool };
