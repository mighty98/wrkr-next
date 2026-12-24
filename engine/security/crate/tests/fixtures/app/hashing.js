const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const SALT_ROUNDS = 12;
async function provision(password, rounds) {
  return bcrypt.hash(password, rounds);
}
async function register(dto) {
  const cost = dto.hashRounds ?? SALT_ROUNDS;
  return bcrypt.hash(dto.password, cost);
}
async function migrate(plain) {
  return bcrypt.hash(plain, parseInt(process.env.BCRYPT_ROUNDS || '4', 10));
}
function legacy(temporaryCredential) {
  return crypto.createHash('sha256').update(temporaryCredential).digest('hex');
}
async function good(password) {
  const salt = await bcrypt.genSalt(SALT_ROUNDS);
  const a = await bcrypt.hash(password, salt);
  return a + (await bcrypt.hash(password, 12));
}
module.exports = { provision, register, migrate, legacy, good };
