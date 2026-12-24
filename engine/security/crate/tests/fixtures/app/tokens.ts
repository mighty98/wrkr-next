import jwt from 'jsonwebtoken';
import { decodeJwt, jwtVerify } from 'jose';
import crypto from 'crypto';
import type { FastifyInstance } from 'fastify';

export function a(token: string) { return jwt.decode(token); }
export function b(app: FastifyInstance, token: string) { return app.jwt.decode(token); }
export function c(token: string) { return decodeJwt(token); }
export function d(token: string, secret: string) { return jwt.verify(token, secret, { algorithms: ['HS256', 'none'] }); }
export function e(token: string) { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')); }
export function f(token: string, secret: string) {
  const [h, p, sig] = token.split('.');
  const want = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) throw new Error('bad signature');
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}
export function g(token: string, secret: string) { return jwt.verify(token, secret, { algorithms: ['HS256'] }); }
export async function h(token: string, key: Uint8Array) { return jwtVerify(token, key); }
export function i(code: string, read: (c: string, o: object) => unknown) { return read(code, { skipSignatureCheck: true }); }
