// What this app's server makes itself: a number for each order, another one each time.
const { randomInt } = require('node:crypto');
module.exports = ({ pathname }) => (pathname === '/order' ? { type: 'application/json', body: JSON.stringify({ number: randomInt(1e4, 1e5) }) } : null);
