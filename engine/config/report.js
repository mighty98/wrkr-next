// wrkr.report/v1: the one envelope every check of the wrkr prints.
// The JSON Schema lives in ../schema/wrkr-report-v1.json (a copy of the repo's
// schema/wrkr-report-v1.json; a test keeps them equal). validateReport() checks
// a value against it with no dependencies: it understands the keywords the
// schema uses (type, required, properties, const, enum, minLength, minimum,
// pattern, items, $ref, propertyNames, additionalProperties).
// Shared with @thewrkr/review and @thewrkr/security (copied into packages/review and packages/security).

import { readFileSync } from 'node:fs';

export const REPORT_SCHEMA_ID = 'wrkr.report/v1';
export const reportSchema = JSON.parse(readFileSync(new URL('./schema/wrkr-report-v1.json', import.meta.url), 'utf8'));

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const isType = (v, t) => t === typeOf(v) || (t === 'number' && typeof v === 'number');

function check(v, s, at, root, errs) {
  if (s.$ref) s = s.$ref.slice(2).split('/').reduce((o, k) => o[k], root);
  if (s.type && ![].concat(s.type).some((t) => isType(v, t))) return errs.push(`${at}: must be ${[].concat(s.type).join(' or ')}`);
  if ('const' in s && v !== s.const) errs.push(`${at}: must be ${JSON.stringify(s.const)}`);
  if (s.enum && !s.enum.includes(v)) errs.push(`${at}: must be one of ${s.enum.join(', ')}`);
  if (typeof v === 'string') {
    if (s.minLength && v.length < s.minLength) errs.push(`${at}: must not be empty`);
    if (s.pattern && !new RegExp(s.pattern, 'u').test(v)) errs.push(`${at}: does not match ${s.pattern}`);
  }
  if (typeof v === 'number' && s.minimum !== undefined && v < s.minimum) errs.push(`${at}: must be at least ${s.minimum}`);
  if (Array.isArray(v) && s.items) v.forEach((x, i) => check(x, s.items, `${at}[${i}]`, root, errs));
  if (typeOf(v) === 'object') {
    for (const k of s.required || []) if (!(k in v)) errs.push(`${at}: ${k} is missing`);
    for (const [k, x] of Object.entries(v)) {
      if (s.propertyNames) check(k, s.propertyNames, `${at} key ${JSON.stringify(k)}`, root, errs);
      if (s.properties && k in s.properties) check(x, s.properties[k], `${at}.${k}`, root, errs);
      else if (s.additionalProperties && typeof s.additionalProperties === 'object') check(x, s.additionalProperties, `${at}.${k}`, root, errs);
    }
  }
}

/** Problems with a wrkr.report/v1 value, in plain words; empty when it is valid. */
export function validateReport(value) {
  const errs = [];
  check(value, reportSchema, 'report', reportSchema, errs);
  return errs;
}

export function assertReport(value) {
  const errs = validateReport(value);
  if (errs.length) throw new Error(`not a valid ${REPORT_SCHEMA_ID} report:\n- ${errs.slice(0, 20).join('\n- ')}`);
  return value;
}

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

export function bySeverity(findings) {
  const m = {};
  for (const f of findings) m[f.severity] = (m[f.severity] || 0) + 1;
  return m;
}
