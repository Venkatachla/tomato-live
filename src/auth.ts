import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyRequest } from 'fastify';

const scrypt = promisify(scryptCallback);
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64) as Buffer;
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [saltHex, keyHex] = encoded.split(':');
  if (!saltHex || !keyHex || !/^[a-f0-9]+$/i.test(saltHex + keyHex)) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length) as Buffer;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
export const roles = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = typeof roles[number];

export type AuthenticatedActor = { sub: string; role: string };
export async function authenticate(request: FastifyRequest): Promise<AuthenticatedActor | null> {
  try {
    await request.jwtVerify();
    const user = request.user as AuthenticatedActor;
    return typeof user?.sub === 'string' && typeof user?.role === 'string' ? user : null;
  } catch {
    return null;
  }
}
