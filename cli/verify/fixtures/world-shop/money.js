// A dollar price in cents, in euros at today's rate, as text with two decimals.
exports.toEuros = (cents, rate) => (Math.round(cents * rate) / 100).toFixed(2);
