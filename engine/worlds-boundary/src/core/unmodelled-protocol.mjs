/**
 * Protocol families that Universal Core v1 deliberately does not translate
 * into HTTP semantics.  The classifier accepts only package-name evidence: it
 * neither imports project code nor guesses message formats, routing, delivery
 * guarantees, framing, or stream lifecycle.
 */
const exact = Object.freeze({
  '@grpc/grpc-js': 'grpc',
  'grpc': 'grpc',
  'tonic': 'grpc',
  'tonic-build': 'grpc',
  'prost': 'binary',
  'amqplib': 'queue',
  'kafkajs': 'queue',
  'nats': 'queue',
  'bullmq': 'queue',
  'zeromq': 'binary',
  'msgpackr': 'binary',
  'protobufjs': 'binary',
  'socket.io': 'streaming',
  'ws': 'streaming',
});
const codes = Object.freeze({ grpc: 'UNSUPPORTED_PROTOCOL_GRPC', queue: 'UNSUPPORTED_PROTOCOL_QUEUE', binary: 'UNSUPPORTED_PROTOCOL_BINARY', streaming: 'UNSUPPORTED_PROTOCOL_STREAMING' });

export function classifyUnmodelledProtocolDependency(name) {
  if (typeof name !== 'string') return null;
  const protocol = exact[name.toLowerCase()] ?? null;
  return protocol === null ? null : Object.freeze({ protocol, refusalCode: codes[protocol] });
}

export function refusalForUnmodelledProtocolBoundary(boundary) {
  if (!boundary || typeof boundary !== 'object' || boundary.kind !== 'unmodelled-protocol-boundary') return null;
  const protocol = boundary.protocol;
  return typeof protocol === 'string' && Object.hasOwn(codes, protocol) ? codes[protocol] : null;
}
