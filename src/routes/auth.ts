import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { hashPassword, roles, verifyPassword } from '../auth.js';
import { errorResponseSchema } from '../schemas.js';

const publicRoles = ['customer', 'restaurant', 'rider'] as const;
const registerSchema = z.object({ email: z.string().email().max(254), password: z.string().min(12).max(128), role: z.enum(publicRoles) });
const loginSchema = z.object({ email: z.string().email().max(254), password: z.string().min(1).max(128) });
const response = { 200: { type: 'object', properties: { id: { type: 'string' }, token: { type: 'string' }, role: { type: 'string' } } }, 400: errorResponseSchema, 401: errorResponseSchema, 409: errorResponseSchema, 500: errorResponseSchema };
export async function registerAuthRoutes(app: FastifyInstance, pool: Pool): Promise<void> {
  app.post('/api/auth/register', { schema: { tags: ['auth'], body: { type: 'object', required: ['email','password','role'], properties: { email: { type: 'string', format: 'email' }, password: { type: 'string', minLength: 12 }, role: { type: 'string', enum: [...roles] } } }, response } }, async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: 'REQUEST_ERROR', message: parsed.error.issues[0]?.message ?? 'Invalid request' } });
    const { email, password, role } = parsed.data;
    try {
      const result = await pool.query<{ id: string }>('INSERT INTO users(email,password_hash,role) VALUES($1,$2,$3) RETURNING id', [email.toLowerCase(), await hashPassword(password), role]);
      const id = result.rows[0]!.id;
      return { id, role, token: app.jwt.sign({ sub: id, role }) };
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') return reply.code(409).send({ error: { code: 'REQUEST_ERROR', message: 'Email already registered' } });
      throw error;
    }
  });
  app.post('/api/auth/login', { schema: { tags: ['auth'], body: { type: 'object', required: ['email','password'], properties: { email: { type: 'string', format: 'email' }, password: { type: 'string' } } }, response } }, async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: 'REQUEST_ERROR', message: parsed.error.issues[0]?.message ?? 'Invalid request' } });
    const result = await pool.query<{ id: string; password_hash: string; role: string }>('SELECT id,password_hash,role FROM users WHERE email=$1', [parsed.data.email.toLowerCase()]);
    const user = result.rows[0];
    if (!user || !(await verifyPassword(parsed.data.password, user.password_hash))) return reply.code(401).send({ error: { code: 'REQUEST_ERROR', message: 'Invalid email or password' } });
    return { id: user.id, role: user.role, token: app.jwt.sign({ sub: user.id, role: user.role }) };
  });
}
