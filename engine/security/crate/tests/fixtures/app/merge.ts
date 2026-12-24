import express from 'express';
const app = express();
const defaults: Record<string, any> = { theme: { dark: false } };

function deepMerge(target: Record<string, any>, source: Record<string, any>) {
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value && typeof value === 'object') {
      if (typeof target[key] !== 'object') target[key] = {};
      deepMerge(target[key], value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

function safeMerge(target: Record<string, any>, source: Record<string, any>) {
  for (const key of Object.keys(source)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const value = source[key];
    if (value && typeof value === 'object') {
      if (typeof target[key] !== 'object') target[key] = {};
      safeMerge(target[key], value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

app.post('/prefs', (req, res) => res.json(deepMerge(defaults, JSON.parse(String(req.headers['x-prefs'])))));
app.post('/prefs-safe', (req, res) => res.json(safeMerge(defaults, req.body)));
export const fixed = deepMerge({}, { theme: { dark: true } });
