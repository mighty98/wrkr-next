// A GraphQL response's errors and extensions are never synthesized (no browser):
//   node --test engine/state/graphql-protocol.test.mjs
// They are the protocol's, not data: a response that answers has none.
// Typed by how the app reads them, Apollo threw them on every render
// (Twenty: CombinedGraphQLErrors: zq).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Shapes, protocol } from './shape.js';

test('a GraphQL response\'s top-level errors and extensions are not fields; data, and the same names elsewhere, are', () => {
  const gql = 'POST h/graphql #ab12cd34';
  const rest = 'GET h/api/form';
  protocol.graphql = (endpoint) => endpoint === gql;
  try {
    const shapes = new Shapes();
    assert.equal(shapes.record(`${gql}||errors`), false, 'errors: the protocol\'s');
    assert.equal(shapes.record(`${gql}||extensions`), false, 'extensions: the protocol\'s');
    assert.equal(shapes.record(`${gql}||data`), true, 'data: a field');
    assert.equal(shapes.record(`${gql}|data|errors`), true, 'a field of the data named errors: a field');
    assert.equal(shapes.record(`${rest}||errors`), true, 'a REST body\'s errors: a field');
    assert.deepEqual(Object.keys(shapes.get(gql)).filter((k) => typeof k === 'string'), ['data']);
  } finally {
    protocol.graphql = () => false;
  }
});

test('a GraphQL response the engine decided always carries data; an unknown one stays a placeholder; REST is as decided', () => {
  const gql = 'POST h/graphql #ab12cd34';
  const rest = 'GET h/api/name';
  protocol.graphql = (endpoint) => endpoint.startsWith('POST h/graphql');
  try {
    const shapes = new Shapes();
    shapes.setAt(gql, '', 'zq1x');
    assert.deepEqual(shapes.body(gql), { data: null }, 'a text marker at its root: data null');
    shapes.setAt(gql, '', {});
    assert.deepEqual(shapes.body(gql), { data: null }, '{} at its root: data null');
    shapes.setAt(rest, '', 'zq1x');
    assert.equal(shapes.body(rest), 'zq1x', 'REST: as decided');
    shapes.record(`POST h/graphql #ffffffff||data`);
    assert.ok('data' in shapes.body('POST h/graphql #ffffffff'), 'learned data: kept');
  } finally {
    protocol.graphql = () => false;
  }
});
