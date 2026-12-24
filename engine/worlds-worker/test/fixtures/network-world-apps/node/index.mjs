// A Node service using the built-in fetch.
const rates = await fetch('https://api.rates.example.com/v1/rates');
console.log('RATES', rates.status, await rates.text());
try {
  await fetch('https://telemetry.vendor.example.io/collect');
  console.log('ESCAPE-ANSWERED'); process.exit(1);
} catch { console.log('ESCAPE-REFUSED'); }
