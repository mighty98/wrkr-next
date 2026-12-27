// The number of an order is another one each time.
const json = (x) => ({ type: 'application/json', body: JSON.stringify(x) });
module.exports = ({ pathname }) => (pathname === '/order' ? json({ number: 1000 + Math.floor(Math.random() * 9000) }) : pathname === '/send' ? json({}) : null);
