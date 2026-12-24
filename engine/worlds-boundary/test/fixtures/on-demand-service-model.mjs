// A service description and independent acceptance examples; no service server implementation.
export function stockCandidate() {
  const responses = { '200': { description: 'Stock row', content: { 'application/json': { schema: { type: 'object' } } } } };
  const read = { entity: 'stock', key: { $ref: '/params/id' } };
  return {
    source: { kind: 'openapi', input: {
      document: { openapi: '3.1.0', info: { title: 'Unseen stock service', version: '1' }, paths: {
        '/stock/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          get: { operationId: 'readStock', responses }, post: { operationId: 'changeStock', responses } },
      } },
      providerId: 'warehouse', name: 'on-demand-stock', selectedOperationIds: ['readStock', 'changeStock'],
      entities: [{ id: 'stock' }], seed: { stock: { one: { count: 2 }, control: { count: 17 } } },
      stateBindings: {
        readStock: { response: { status: 200, body: { $lookup: read } } },
        changeStock: { effects: [{ op: 'merge', ...read, value: { $ref: '/body' } }], response: { status: 200, body: { $lookup: read } } },
      },
    } },
    checks: [
      { id: 'initial-read', providerId: 'warehouse', method: 'GET', path: '/stock/one', expect: { status: 200, body: { count: 2 } } },
      { id: 'write-readback', providerId: 'warehouse', method: 'POST', path: '/stock/one', body: { count: 9 },
        expect: { status: 200, body: { count: 9 }, entities: { stock: { one: { count: 9 }, control: { count: 17 } } } } },
      { id: 'persisted-read', providerId: 'warehouse', method: 'GET', path: '/stock/one', expect: { status: 200, body: { count: 9 } } },
      { id: 'control-read', providerId: 'warehouse', method: 'GET', path: '/stock/control', expect: { status: 200, body: { count: 17 } } },
    ],
  };
}

// A separately authored incident-ticket contract. It uses a static lifecycle
// transition with no request body, rather than the stock service's body merge.
export function ticketCandidate() {
  const responses = { '200': { description: 'Ticket row', content: { 'application/json': { schema: { type: 'object' } } } } };
  const ticket = { entity: 'tickets', key: { $ref: '/params/id' } };
  return {
    source: { kind: 'openapi', input: {
      document: { openapi: '3.1.0', info: { title: 'Incident tickets', version: '1' }, paths: {
        '/tickets/{id}': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], get: { operationId: 'getTicket', responses } },
        '/tickets/{id}/close': { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], post: { operationId: 'closeTicket', responses } },
      } },
      providerId: 'incidentdesk', name: 'incident-ticket-service', selectedOperationIds: ['getTicket', 'closeTicket'],
      entities: [{ id: 'tickets' }], seed: { tickets: { one: { status: 'open', assignee: 'ops' } } },
      stateBindings: {
        getTicket: { response: { status: 200, body: { $lookup: ticket } } },
        closeTicket: { effects: [{ op: 'merge', ...ticket, value: { status: 'closed' } }], response: { status: 200, body: { $lookup: ticket } } },
      },
    } },
    checks: [
      { id: 'ticket-open', providerId: 'incidentdesk', method: 'GET', path: '/tickets/one', expect: { status: 200, body: { status: 'open', assignee: 'ops' } } },
      {
        id: 'close-without-body', providerId: 'incidentdesk', method: 'POST', path: '/tickets/one/close',
        expect: {
          status: 200,
          body: { status: 'closed', assignee: 'ops' },
          entities: { tickets: { one: { status: 'closed', assignee: 'ops' } } },
        },
      },
      { id: 'ticket-closed', providerId: 'incidentdesk', method: 'GET', path: '/tickets/one', expect: { status: 200, body: { status: 'closed', assignee: 'ops' } } },
    ],
  };
}
