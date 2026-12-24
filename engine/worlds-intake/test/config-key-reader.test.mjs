import test from 'node:test';
import assert from 'node:assert/strict';
import { configFileKind, readConfigEntries } from '../src/core/config-key-reader.mjs';

const read = (path, text) => readConfigEntries({ path, text }).map(({ key, keyKind, value, line, placeholder }) => ({ key, keyKind, value, line, ...(placeholder ? { placeholder } : {}) }));

test('configuration files are recognised by their conventional names', () => {
  assert.deepEqual(['.env', '.env.production', '.env.example', 'Dockerfile', 'api.Dockerfile', 'docker-compose.yml', 'compose.prod.yaml', 'infra/main.tf', 'src/main/resources/application-prod.yml', 'appsettings.Development.json', 'deploy/app.yaml', 'config/payments.yml', 'settings.toml', 'package.json', 'src/app.ts', 'node_modules/x/.env'].map(configFileKind),
    ['dotenv', 'dotenv', null, 'dockerfile', 'dockerfile', 'compose', 'compose', 'terraform', 'spring', 'dotnet-appsettings', 'kubernetes', 'generic', 'generic', null, null, null]);
});

test('environment files, images and deployment manifests set environment variables', () => {
  assert.deepEqual(read('.env', 'export PAYMENTS_URL="https://api.pay.example.com/v1"\n# note\nRETRIES=3 # inline\n'), [
    { key: 'PAYMENTS_URL', keyKind: 'env', value: 'https://api.pay.example.com/v1', line: 1 }, { key: 'RETRIES', keyKind: 'env', value: '3', line: 3 }]);
  assert.deepEqual(read('Dockerfile', 'FROM node\nENV API_URL=https://api.example.com MODE="a b"\nENV LEGACY_URL http://legacy.example.net\n').map(entry => [entry.key, entry.value, entry.line]), [['API_URL', 'https://api.example.com', 2], ['MODE', 'a b', 2], ['LEGACY_URL', 'http://legacy.example.net', 3]]);
  assert.deepEqual(read('docker-compose.yml', 'services:\n  app:\n    environment:\n      - RATES_URL=https://rates.example.com\n      LEDGER_ADDR: ledger.example.com:443\n').map(entry => [entry.key, entry.value, entry.line]), [['RATES_URL', 'https://rates.example.com', 4], ['LEDGER_ADDR', 'ledger.example.com:443', 5]]);
  assert.deepEqual(read('deploy/app.yaml', 'kind: Deployment\nspec:\n  containers:\n    - name: app\n      env:\n        - name: WEATHER_URL\n          value: "https://api.weather.example.org"\n').map(entry => [entry.key, entry.value, entry.line]), [['WEATHER_URL', 'https://api.weather.example.org', 7]]);
  assert.deepEqual(read('infra/main.tf', 'resource "x" "y" {\n  environment {\n    variables = {\n      PAYMENTS_URL = "https://api.pay.example.com"\n    }\n  }\n  env {\n    name  = "LEDGER_URL"\n    value = "https://ledger.example.com"\n  }\n}\n').map(entry => [entry.key, entry.value, entry.line]), [['PAYMENTS_URL', 'https://api.pay.example.com', 4], ['LEDGER_URL', 'https://ledger.example.com', 9]]);
});

test('framework configuration is flattened to property keys, and placeholders name the variable they defer to', () => {
  assert.deepEqual(read('src/main/resources/application.yml', 'payments:\n  base-url: ${PAYMENTS_URL:https://api.pay.example.com}\nledger:\n  url: https://ledger.example.com\n'), [
    { key: 'payments.base-url', keyKind: 'property', value: '${PAYMENTS_URL:https://api.pay.example.com}', line: 2, placeholder: { env: 'PAYMENTS_URL', default: 'https://api.pay.example.com' } },
    { key: 'ledger.url', keyKind: 'property', value: 'https://ledger.example.com', line: 4 }]);
  assert.deepEqual(read('appsettings.json', '{\n  "Payments": {\n    "BaseUrl": "https://api.pay.example.com/"\n  }\n}\n'), [{ key: 'Payments:BaseUrl', keyKind: 'property', value: 'https://api.pay.example.com/', line: 3 }]);
  assert.deepEqual(read('config/payments.yml', 'production:\n  url: <%= ENV.fetch("PAYMENTS_URL", "https://api.pay.example.com") %>\n')[0].placeholder, { env: 'PAYMENTS_URL', default: 'https://api.pay.example.com' });
  assert.deepEqual(read('config/settings.toml', '[payments]\nurl = "https://api.pay.example.com"\n'), [{ key: 'payments.url', keyKind: 'property', value: 'https://api.pay.example.com', line: 2 }]);
  assert.deepEqual(read('config/services.yaml', 'parameters:\n  api: \'%env(API_URL)%\'\n')[0].placeholder, { env: 'API_URL', default: null });
});
