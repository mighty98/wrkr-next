// A Node service whose rates API base URL comes from the environment with a
// public default, and which also calls an inventory service by address.
const ratesUrl = process.env.RATES_URL ?? 'https://api.rates.example.com';

const rates = await fetch(`${ratesUrl}/v1/rates`).catch(error => ({ error }));
if (rates.error) console.log('RATES-ERROR', rates.error.cause?.code ?? rates.error.message);
else console.log('RATES', rates.status, JSON.stringify(await rates.json()));

const stock = await fetch('http://10.20.30.40:8080/v1/rates').catch(error => ({ error }));
if (stock.error) console.log('ADDRESS-ERROR', stock.error.cause?.code ?? stock.error.message);
else console.log('ADDRESS', stock.status, JSON.stringify(await stock.json()));

const escaped = await fetch('https://telemetry.vendor.example.io/collect').then(() => true, () => false);
console.log(escaped ? 'ESCAPE-ANSWERED' : 'ESCAPE-REFUSED');
